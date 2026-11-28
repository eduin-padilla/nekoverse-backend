
import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),

  PORT: z.coerce
    .number()
    .int()
    .positive()
    .default(3000),

  CLIENT_URL: z
    .string()
    .url()
    .refine(value => /^https?:\/\//i.test(value), "CLIENT_URL debe usar HTTP o HTTPS")
    .default("http://localhost:5173"),

  MONGODB_URI: z.string().min(1, "MONGODB_URI es obligatoria").refine(
    (value) => value.startsWith("mongodb://") || value.startsWith("mongodb+srv://"), "MONGODB_URI debe ser una URI válida de MongoDB"),
  
  TENRAI_BASE_URL: z.string().url().default("https://api.tenrai.org/v1"),

  JWT_SECRET: z.string().min(64, "JWT_SECRET debe tener al menos 64 caracteres"),
}).refine(config => config.NODE_ENV !== "production" || config.CLIENT_URL.startsWith("https://"), {
  path: ["CLIENT_URL"], message: "CLIENT_URL debe usar HTTPS en producción",
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  console.error(
    "Error en las variables de entorno:",
    result.error.flatten().fieldErrors,
  );

  process.exit(1);
}

export const env = result.data;
