import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env.js";
import {notFoundHandler,errorHandler,} from './middlewares/errorMiddleware.js';
import { csrfMiddleware } from "./middlewares/csrfMiddleware.js";
import animeRouter from "./modules/anime/routes/animeRoutes.js";
import authRouter from "./modules/auth/routes/authRoutes.js";

const app = express();
const clientOrigin = new URL(env.CLIENT_URL).origin;

app.disable("x-powered-by");

app.use(helmet());

app.use(
  cors({
    origin: (origin, callback) => callback(null, origin === clientOrigin),
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization", "X-Neko-CSRF", "X-Neko-Session"],
    exposedHeaders: ["Retry-After"],
  }),
);

app.use(cookieParser());
app.use("/api/v1/auth", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
app.use("/api/v1", csrfMiddleware);
app.use(express.json({ limit: "100kb" }));
app.use('/api/v1/animes', animeRouter)
app.use("/api/v1/auth", authRouter);

app.get("/api/v1/health", (_req, res) => {
  res.status(200).json({success: true,message: "NekoVerse API funcionando",
  timestamp: new Date().toISOString(),});
});

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
