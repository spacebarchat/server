/*
	Spacebar: A FOSS re-implementation and extension of the Discord.com backend.
	Copyright (C) 2023 Spacebar and Spacebar Contributors
	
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

/* eslint-disable @typescript-eslint/ban-ts-comment */
import WS from "ws";
import { genSessionId, WebSocket } from "@spacebar/gateway";
import { Send } from "../util/Send";
import { CLOSECODES, OPCODES } from "../util/Constants";
import { setHeartbeat } from "../util/Heartbeat";
import { IncomingMessage } from "node:http";
import { Close } from "./Close";
import { Message } from "./Message";
import { Deflate, Inflate } from "fast-zlib";
import { URL } from "node:url";
import { Config } from "@spacebar/util";
import { Decoder, Encoder } from "@toondepauw/node-zstd";
import { ProcessLifecycle } from "@spacebar/util/util/ProcessLifecycle";
import { Monitoring } from "../../util/monitoring/Monitoring";
import { Gauge } from "@prometheus-io/client";

// TODO: check rate limit
// TODO: specify rate limit in config
// TODO: check msg max size

export const openConnections: WebSocket[] = [];

const openConnectionCount = Monitoring.attachMetric(
    "spacebar_gateway_open_connection_count",
    new Gauge({
        name: "spacebar_gateway_open_connection_count",
        help: "The total number of HTTP requests received",
        registers: [],
    }),
);

export async function Connection(this: WS.Server, rawSocket: WS, request: IncomingMessage) {
    const socket = new WebSocket(rawSocket);

    openConnections.push(socket);
    openConnectionCount.set(openConnections.length);
    socket.rawSocket.once("close", () => {
        const index = openConnections.indexOf(socket);
        if (index !== -1) openConnections.splice(index, 1);
        openConnectionCount.set(openConnections.length);
    });

    const onShutdown = async () => {
        await Send(socket, {
            op: OPCODES.Reconnect,
            s: socket.sequence++,
            d: Math.round(Math.random() * 5000),
        });

        const closeListeners = socket.rawSocket.listeners("close");
        for (const listener of closeListeners) {
            socket.rawSocket.off("close", listener);
            // noinspection JSVoidFunctionReturnValueUsed - awaiting results
            const res = listener.call(socket, 1000, 0) as void | Promise<void>;
            if (res) await res;
        }

        socket.rawSocket.close(1000);
    };

    if (ProcessLifecycle.state == "stopping" || ProcessLifecycle.state == "stopped") return await onShutdown();
    ProcessLifecycle.eventEmitter.once("stopping", onShutdown);
    rawSocket.once("close", () => {
        ProcessLifecycle.eventEmitter.removeListener("stopping", onShutdown);
    });

    const forwardedFor = Config.get().security.forwardedFor;
    const ipAddress = forwardedFor ? (request.headers[forwardedFor.toLowerCase()] as string) : request.socket.remoteAddress;

    socket.ipAddress = ipAddress;
    socket.userAgent = request.headers["user-agent"] as string;

    if (!ipAddress && Config.get().security.cdnSignatureIncludeIp) {
        console.error("Gateway connection rejected: No IP address found.");
        return socket.rawSocket.close(CLOSECODES.Decode_error, "Gateway connection rejected: IP address is required.");
    }

    if (!socket.userAgent && Config.get().security.cdnSignatureIncludeUserAgent) {
        console.error("Gateway connection rejected: No User-Agent header found.");
        return socket.rawSocket.close(CLOSECODES.Decode_error, "Gateway connection rejected: User-Agent header is required.");
    }

    if (request.headers.cookie?.split("; ").find((x) => x.startsWith("__sb_sessid="))) {
        socket.fingerprint = request.headers.cookie
            .split("; ")
            .find((x) => x.startsWith("__sb_sessid="))
            ?.split("=")[1];
    }

    //Create session ID when the connection is opened. This allows gateway dump to group the initial websocket messages with the rest of the conversation.
    socket.session_id = "TEMP_" + genSessionId(); //Set the session of the WebSocket object

    try {
        socket.rawSocket.once("close", (code, reason) => Close(socket, code, reason));
        socket.rawSocket.on("message", (data, isBinary) => Message(socket, data as Buffer));
        socket.rawSocket.on("error", (err) => console.error(`[Gateway/${socket.user_id ?? socket.ipAddress}]`, err));

        console.log(`[Gateway] New connection from ${ipAddress}, total ${this.clients.size}`);

        if (process.env.WS_LOGEVENTS)
            [
                "close",
                "error",
                "upgrade",
                //"message",
                "open",
                "ping",
                "pong",
                "unexpected-response",
            ].forEach((x) => {
                socket.rawSocket.on(x, (y) => console.log(x, y));
            });

        const { searchParams } = new URL(`http://localhost${request.url}`);
        // @ts-ignore
        socket.encoding = searchParams.get("encoding") || "json";
        if (!["json", "etf"].includes(socket.encoding)) {
            console.error(`[Gateway/${socket.ipAddress}] Unknown encoding: ${socket.encoding}`);
            return socket.rawSocket.close(CLOSECODES.Decode_error);
        }

        socket.version = Number(searchParams.get("version")) || 8;
        if (socket.version != 8) {
            console.error(`[Gateway/${socket.ipAddress}] Invalid API version: ${socket.version}`);
            return socket.rawSocket.close(CLOSECODES.Invalid_API_version);
        }

        // @ts-ignore
        socket.compress = searchParams.get("compress") || "";
        if (socket.compress) {
            if (socket.compress === "zlib-stream") {
                socket.deflate = new Deflate();
                socket.inflate = new Inflate();
            } else if (socket.compress === "zstd-stream") {
                socket.zstdEncoder = new Encoder(6);
                socket.zstdDecoder = new Decoder();
            } else {
                console.error(`[Gateway/${socket.user_id}] Unknown compression: ${socket.compress}`);
                return socket.rawSocket.close(CLOSECODES.Decode_error);
            }
        }

        setHeartbeat(socket);

        await Send(socket, {
            op: OPCODES.Hello,
            d: {
                heartbeat_interval: Config.get().gateway.heartbeatIntervalMs,
            },
        });

        socket.readyTimeout = setTimeout(() => socket.rawSocket.close(CLOSECODES.Session_timed_out), Config.get().gateway.readyTimeoutMs);
    } catch (error) {
        console.error(error);
        return socket.rawSocket.close(CLOSECODES.Unknown_error);
    }
}
