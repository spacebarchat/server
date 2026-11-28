/*
	Spacebar: A FOSS re-implementation and extension of the Discord.com backend.
	Copyright (C) 2026 Spacebar and Spacebar Contributors
	
	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU Affero General Public License as published
	by the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
	
	This program is distributed in the hope that it will be useful,
	but WITHOUT ANY WARRANTY; without even the implied warranty of
	MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
	GNU Affero General Public License for more details.
	
	You should have received a copy of the GNU Affero General Public License
	along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import EventEmitter from "node:events";
import { randomUUID } from "node:crypto";
import amqp, { Channel, ChannelModel } from "amqplib";
import { Gauge } from "@prometheus-io/client";
import { sleep, arraySum } from "@spacebar/extensions";
import { EVENT, Event, EventOpts } from "@spacebar/util";
import { Monitoring } from "../../../monitoring/Monitoring";
import { ProcessLifecycle } from "../../ProcessLifecycle";
import { BaseEventListener } from "./BaseEventListener";

export class RabbitMqSingleListener extends BaseEventListener {
    static openListenersMetric: Gauge<"host">;
    private readonly host: string;
    private connection?: ChannelModel;
    private channel?: Channel;
    eventEmitter: EventEmitter;
    openListenersMetric: Gauge.Internal<"host">;

    constructor(host: string) {
        super();
        this.eventEmitter = new EventEmitter();
        this.host = host;

        RabbitMqSingleListener.openListenersMetric = Monitoring.attachMetric(
            "spacebar_ipc_unix_listener_open_listener_count",
            new Gauge<"host">({
                name: "spacebar_ipc_rabbitmqsingle_listener_open_listener_count",
                help: "Amount of open listeners on unix socket",
                labelNames: ["host"],
                registers: [],
            }),
        );
        this.openListenersMetric = RabbitMqSingleListener.openListenersMetric.labels({ host });
    }

    async init() {
        while (!this.connection) {
            try {
                console.log(`[RabbitMQSingleListener] Connecting to: ${this.host}`);
                this.connection = await amqp.connect(this.host, {
                    timeout: 1000 * 60,
                    noDelay: true,
                });
                console.log(`[RabbitMQSingleListener] Connected to: ${this.host}`);
            } catch (e) {
                console.log(`[RabbitMQSingleListener] Failed to connect to to: ${this.host}: ${e}`);
                await sleep(1000);
            }
        }
        this.channel = await this.connection.createChannel();

        ProcessLifecycle.eventEmitter.once("stopped", async () => await this.close());

        this.connection.on("error", (err) => {
            console.error("[RabbitMQSingleListener] Connection error:", err);
        });

        this.connection.on("close", () => {
            console.error("[RabbitMQSingleListener] Connection closed");
            sleep(1000).then(() => {
                this.init().catch((e) => console.error("[RabbitMQSingleListener] Failed to schedule reconnection:", e));
            });
        });

        // actually set up event receiving?
        await this.channel.assertExchange("-", "fanout", { durable: false });
        const q = await this.channel.assertQueue("-", {
            exclusive: false,
            autoDelete: true,
            messageTtl: 5000,
        });

        const consumerTag = randomUUID();
        await this.channel.bindQueue(q.queue, "-", "");
        await this.channel.consume(
            q.queue,
            (opts) => {
                if (!opts) return;
                const data = JSON.parse(opts.content.toString()) as { id: EVENT; event: Event };

                this.eventEmitter.emit(data.id, data.event);
            },
            {
                consumerTag,
            },
        );
    }

    async close(): Promise<void> {
        await this.channel?.close();
        this.channel = undefined;
        await this.connection?.close();
        this.connection = undefined;
        RabbitMqSingleListener.openListenersMetric.remove({ host: this.host });
    }

    async listen(event: string, callback: (event: EventOpts) => unknown): Promise<() => Promise<void>> {
        const listener = (data: Event) => {
            callback({
                ...data,
                cancel,
            });
        };

        this.eventEmitter.addListener(event, listener);
        this.openListenersMetric.set(arraySum(this.eventEmitter.eventNames().map((e) => this.eventEmitter.listeners(e).length)));

        const cancel = async () => {
            this.eventEmitter.removeListener(event, listener);
            this.eventEmitter.setMaxListeners(this.eventEmitter.getMaxListeners() - 1);
            this.openListenersMetric.set(arraySum(this.eventEmitter.eventNames().map((e) => this.eventEmitter.listeners(e).length)));
        };

        this.eventEmitter.setMaxListeners(this.eventEmitter.getMaxListeners() + 1);

        return cancel;
    }
}
