import { once } from "node:events";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/app.js";

const { jwtSecret, compare, hash, findOne, findById, create } = vi.hoisted(() => ({
  jwtSecret: "rate-limit-test-key".repeat(4),
  compare: vi.fn<(password: string, hash: string) => Promise<boolean>>(),
  hash: vi.fn<(password: string, cost: number) => Promise<string>>(),
  findOne: vi.fn(),
  findById: vi.fn(),
  create: vi.fn(),
}));

vi.mock("bcrypt", async importOriginal => {
  const original = await importOriginal<{ default: typeof bcrypt }>();
  return { default: { compare, hash, getRounds: original.default.getRounds } };
});
vi.mock("../src/config/env.js", () => ({ env: { JWT_SECRET: jwtSecret, CLIENT_URL: "http://localhost:5173", NODE_ENV: "test" } }));
vi.mock("../src/modules/auth/models/userModel.js", () => ({ UserModel: { findOne, findById, create } }));

const origin = "http://localhost:5173";
const user = { _id: "507f1f77bcf86cd799439011", email: "neko@example.test", username: "neko", role: "user", isActive: true, tokenVersion: 0, password: "test-hash" };
const password = "test-password";
const registration = { username: "other_user", email: "other@example.test", password };
const passwordChange = { currentPassword: password, newPassword: "different-password" };
const token = () => jwt.sign({ sub: user._id, tokenVersion: user.tokenVersion }, jwtSecret);
const minute = 60_000;
let clock = Date.now();
let url: string;
let port: number;
let observeClose: (() => void) | undefined;
const server = createServer((req, res) => {
  // Inject a socket-derived address in this fixture only, without trusting forwarded headers.
  const ip = req.headers["x-test-remote-ip"];
  if (typeof ip === "string") Object.defineProperty(req, "ip", { value: ip });
  if (observeClose) {
    res.once("close", observeClose);
    observeClose = undefined;
  }
  app(req, res);
});

function request(path: string, body: object, options: { ip?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}) {
  const headers: Record<string, string> = { Origin: origin, "X-Neko-CSRF": "1", "Content-Type": "application/json", ...options.headers };
  if (options.ip) headers["X-Test-Remote-IP"] = options.ip;
  return fetch(`${url}/${path}`, {
    method: path === "change-password" ? "PATCH" : "POST", headers, body: JSON.stringify(body), signal: options.signal,
  });
}

function login(email = user.email, options?: Parameters<typeof request>[2]) {
  return request("login", { email, password }, options);
}

async function pipelineLogin(body: object, count: number) {
  const payload = JSON.stringify(body);
  const requests = Array.from({ length: count }, (_, index) => [
    "POST /api/v1/auth/login HTTP/1.1",
    "Host: localhost",
    `Origin: ${origin}`,
    "X-Neko-CSRF: 1",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(payload)}`,
    `Connection: ${index === count - 1 ? "close" : "keep-alive"}`,
    "", payload,
  ].join("\r\n"));
  const socket = createConnection(port, "127.0.0.1");
  let data = "";
  socket.setEncoding("utf8");
  socket.on("data", chunk => { data += chunk; });
  const ended = once(socket, "end");
  socket.write(requests.join(""));
  await ended;
  return Array.from(data.matchAll(/HTTP\/1\.1 (\d{3}) /g), match => Number(match[1]));
}

function waitFor<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function setTime(offset: number) {
  vi.setSystemTime(clock + offset);
}

async function expectLimited(response: Response, seconds: number) {
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe(String(seconds));
  expect(response.headers.get("Access-Control-Expose-Headers")).toContain("Retry-After");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await response.json()).toMatchObject({ success: false, code: "AUTH_RATE_LIMITED" });
}

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Falta el puerto TCP de pruebas");
  port = address.port;
  url = `http://127.0.0.1:${port}/api/v1/auth`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock += 60 * minute;
  setTime(0);
  compare.mockReset().mockResolvedValue(false);
  hash.mockReset().mockResolvedValue("new-test-hash");
  findOne.mockReset().mockReturnValue({ select: async () => user });
  findById.mockReset().mockReturnValue({ select: async () => user });
  create.mockReset().mockResolvedValue(user);
});

afterEach(() => {
  observeClose = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Cuotas de autenticación", () => {
  it("agrupa correos normalizados e IPv6 del mismo /56, mantiene otros cupos y devuelve el tiempo restante", async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await login(" NEKO@EXAMPLE.TEST ", { ip: "2001:db8:1234:aa00::1" })).status).toBe(401);
    }
    expect(findOne).toHaveBeenCalledWith({ email: user.email });
    setTime(2 * minute);
    await expectLimited(await login(user.email, { ip: "2001:db8:1234:aaff::2" }), 480);
    expect(findOne).toHaveBeenCalledTimes(5);
    expect(compare).toHaveBeenCalledTimes(5);
    expect((await login(user.email, { ip: "2001:db8:1234:ab00::1" })).status).toBe(401);
    expect((await login("other@example.test", { ip: "2001:db8:1234:aaff::2" })).status).toBe(401);
    setTime(10 * minute);
    expect((await login(user.email, { ip: "2001:db8:1234:aaff::2" })).status).toBe(401);
  });

  it("aplica el límite de login por IP después de CSRF, antes de Zod, e ignora X-Forwarded-For", async () => {
    expect(app.get("trust proxy")).toBe(false);
    expect((await request("login", {}, { headers: { Origin: "https://other.test" } })).status).toBe(403);
    for (let attempt = 0; attempt < 30; attempt++) {
      expect((await request("login", {})).status).toBe(400);
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expectLimited(await login(user.email, { headers: { "X-Forwarded-For": "192.0.2.5" } }), 600);
    await expectLimited(await login(user.email, { ip: "::ffff:127.0.0.1" }), 600);
    expect(findOne).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("aplica una cuota independiente al registro y permite registrar al vencer su ventana", async () => {
    findOne.mockResolvedValue(null);
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await request("register", registration)).status).toBe(201);
    }
    await expectLimited(await request("register", registration), 1800);
    expect(findOne).toHaveBeenCalledTimes(5);
    expect(hash).toHaveBeenCalledTimes(5);
    expect(create).toHaveBeenCalledTimes(5);
    expect((await request("login", {})).status).toBe(400);
    setTime(30 * minute);
    expect((await request("register", registration)).status).toBe(201);
  });

  it("aplica el límite por IP antes de autenticar el cambio de contraseña", async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await request("change-password", passwordChange, { headers: { Authorization: "Bearer invalid" } });
      expect(response.status).toBe(401);
    }
    await expectLimited(await request("change-password", passwordChange, { headers: { Authorization: `Bearer ${token()}` } }), 900);
    expect(findById).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
  });

  it("comparte el límite de cambio de contraseña por cuenta entre redes y tokens válidos", async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await request("change-password", passwordChange, {
        ip: `192.0.2.${attempt + 1}`, headers: { Authorization: `Bearer ${token()}` },
      });
      expect(response.status).toBe(400);
    }
    await expectLimited(await request("change-password", passwordChange, {
      ip: "192.0.2.6", headers: { Authorization: `Bearer ${token()}` },
    }), 900);
    expect(findById).toHaveBeenCalledTimes(11);
    expect(compare).toHaveBeenCalledTimes(5);
    expect(hash).not.toHaveBeenCalled();
  });

  it("descuenta logins exitosos y 5xx del cupo compuesto, pero nunca del cupo por IP", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    compare.mockResolvedValue(true);
    for (let attempt = 0; attempt < 30; attempt++) {
      if (attempt % 2 === 0) {
        expect((await login()).status).toBe(200);
      } else {
        compare.mockRejectedValueOnce(new Error("Fallo simulado"));
        expect((await login()).status).toBe(500);
      }
    }
    await expectLimited(await login(), 600);
    expect(compare).toHaveBeenCalledTimes(30);
    expect(log).toHaveBeenCalledTimes(15);
  });

  it("reserva intentos concurrentes y devuelve el cobro de los rechazos del propio limitador", async () => {
    const allStarted = waitFor<void>();
    const firstRead = waitFor<typeof user>();
    const remainingReads = waitFor<typeof user>();
    let reads = 0;
    findOne.mockReturnValue({ select: () => {
      reads++;
      if (reads === 5) allStarted.resolve();
      return reads === 1 ? firstRead.promise : remainingReads.promise;
    } });
    compare.mockResolvedValue(true);
    const pending = Array.from({ length: 5 }, () => login());
    try {
      await allStarted.promise;
      await expectLimited(await login(), 600);
      await expectLimited(await login(), 600);
      firstRead.resolve(user);
      expect((await Promise.race(pending)).status).toBe(200);
      findOne.mockReturnValueOnce({ select: async () => user });
      expect((await login()).status).toBe(200);
    } finally {
      firstRead.resolve(user);
      remainingReads.resolve(user);
      await Promise.allSettled(pending);
    }
  });

  it("concede exactamente cinco intentos de identidad en una ráfaga en una sola conexión", async () => {
    expect(await pipelineLogin({ email: user.email, password }, 6)).toEqual([401, 401, 401, 401, 401, 429]);
    expect(compare).toHaveBeenCalledTimes(5);
  });

  it("concede exactamente treinta intentos por IP en una ráfaga en una sola conexión", async () => {
    expect(await pipelineLogin({}, 31)).toEqual([...Array<number>(30).fill(400), 429]);
    expect(findOne).not.toHaveBeenCalled();
  });

  it("conserva el cargo de un intento interrumpido aunque bcrypt devuelva éxito después", async () => {
    const started = waitFor<void>();
    const result = waitFor<boolean>();
    const closed = waitFor<void>();
    observeClose = closed.resolve;
    compare.mockImplementationOnce(() => {
      started.resolve();
      return result.promise;
    });
    const stop = new AbortController();
    const response = login(user.email, { signal: stop.signal }).catch((error: unknown) => error);
    try {
      await started.promise;
      stop.abort();
      expect(await response).toMatchObject({ name: "AbortError" });
      await closed.promise;
    } finally {
      result.resolve(true);
    }
    for (let attempt = 0; attempt < 4; attempt++) expect((await login()).status).toBe(401);
    await expectLimited(await login(), 600);
    expect(compare).toHaveBeenCalledTimes(5);
  });

  it("una respuesta de la ventana anterior no descuenta un fallo de la ventana nueva", async () => {
    const started = waitFor<void>();
    const result = waitFor<boolean>();
    compare.mockImplementationOnce(() => {
      started.resolve();
      return result.promise;
    });
    const old = login();
    try {
      await started.promise;
      setTime(10 * minute);
      for (let attempt = 0; attempt < 5; attempt++) expect((await login()).status).toBe(401);
      result.resolve(true);
      expect((await old).status).toBe(200);
      await expectLimited(await login(), 600);
    } finally {
      result.resolve(true);
      await old;
    }
  });
});

describe("Cupo bcrypt", () => {
  it("usa un hash ficticio válido de coste 12 para identidades inexistentes o inactivas", async () => {
    findOne.mockReturnValueOnce({ select: async () => null }).mockReturnValueOnce({ select: async () => ({ ...user, isActive: false }) });
    compare.mockResolvedValue(true);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await login();
      expect(response.status).toBe(401);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await response.json()).toEqual({ success: false, message: "Credenciales incorrectas" });
    }
    const dummyHash = compare.mock.calls[0]?.[1];
    expect(dummyHash).toBeDefined();
    expect(compare.mock.calls[1]?.[1]).toBe(dummyHash);
    expect(bcrypt.getRounds(dummyHash ?? "")).toBe(12);
  });

  it("comparte cuatro cupos entre endpoints, rechaza sin cola y libera un cupo después de un fallo", async () => {
    const allStarted = waitFor<void>();
    const failure = waitFor<boolean>();
    const finish = waitFor<boolean>();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    findOne.mockReturnValue({ select: async () => null }).mockReturnValueOnce({ select: async () => ({ ...user, isActive: false }) });
    compare.mockImplementation(() => {
      const active = compare.mock.calls.length;
      if (active === 4) allStarted.resolve();
      return active === 1 ? failure.promise.then(() => { throw new Error("bcrypt falló"); }) : finish.promise;
    });
    const pending = Array.from({ length: 4 }, (_, index) => login(`neko${index}@example.test`));
    try {
      await allStarted.promise;
      const fifth = await login("fifth@example.test");
      findOne.mockResolvedValueOnce(null);
      for (const response of [
        fifth,
        await request("register", registration),
        await request("change-password", passwordChange, { headers: { Authorization: `Bearer ${token()}` } }),
      ]) {
        expect(response.status).toBe(503);
        expect(response.headers.get("Retry-After")).toBe("2");
        expect(await response.json()).toMatchObject({ success: false, code: "AUTH_BUSY" });
      }
      expect(compare).toHaveBeenCalledTimes(4);
      expect(hash).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();

      failure.resolve(false);
      const statuses = await Promise.race(pending.map(async response => (await response).status));
      expect(statuses).toBe(500);
      findOne.mockResolvedValueOnce(null);
      expect((await request("register", registration)).status).toBe(201);
      expect(hash).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      failure.resolve(false);
      finish.resolve(false);
      await Promise.allSettled(pending);
    }
  });

  it("no retiene un cupo durante la escritura de registro en MongoDB", async () => {
    const writesStarted = waitFor<void>();
    const writes = waitFor<typeof user>();
    findOne.mockResolvedValue(null);
    create.mockImplementation(() => {
      if (create.mock.calls.length === 4) writesStarted.resolve();
      return writes.promise;
    });
    const pending = Array.from({ length: 4 }, (_, index) => request("register", registration, { ip: `192.0.2.${index + 1}` }));
    try {
      await writesStarted.promise;
      findOne.mockReturnValueOnce({ select: async () => null });
      expect((await login()).status).toBe(401);
    } finally {
      writes.resolve(user);
      await Promise.allSettled(pending);
    }
  });
});
