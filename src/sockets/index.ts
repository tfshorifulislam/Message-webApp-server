import http from "http";
import { Server } from "socket.io";
import config from "../config";
import { setSocketIO } from "./io";
import { authenticateSocket } from "./socket.auth";
import { registerSocketEvents } from "./socket.events";

export function initializeSocketServer(httpServer: http.Server): Server {
  const io = new Server(httpServer, {
    cors: {
      origin: config.frontendUrl,
      credentials: true,
    },
  });

  io.use(authenticateSocket);

  io.on("connection", (socket) => {
    void registerSocketEvents(io, socket);
  });

  setSocketIO(io);
  return io;
}
