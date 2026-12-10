import mongoose from "mongoose";

export const databaseName = "nekoverse_integration";
export const replicaSet = "nekoverse-integration-rs";
export const replicaMember = "mongo-integration:27017";
const timeout = 4_000;

export function createIntegrationMongo() {
  const rawPort = process.env.NEKOVERSE_TEST_MONGO_PORT ?? "37017";
  const port = Number(rawPort);
  if (!/^\d{4,5}$/.test(rawPort) || port < 1024 || port > 65535 || port === 27017) {
    throw new Error("NEKOVERSE_TEST_MONGO_PORT debe indicar un puerto local de pruebas distinto de 27017.");
  }

  // The test accepts a loopback port only, never an application connection string.
  const client = new mongoose.mongo.MongoClient(`mongodb://127.0.0.1:${port}/${databaseName}`, {
    directConnection: true, replicaSet, readPreference: "primary",
    serverSelectionTimeoutMS: timeout, connectTimeoutMS: timeout, socketTimeoutMS: timeout * 2,
  });
  const database = client.db(databaseName);

  async function connect() {
    try {
      await client.connect();
    } catch {
      throw new Error("MongoDB de integración no está disponible. Inicia compose.integration.yaml y espera a que esté healthy.");
    }

    const hello = await database.command({ hello: 1 });
    if (hello.setName !== replicaSet || hello.me !== replicaMember || hello.isWritablePrimary !== true ||
        !Array.isArray(hello.hosts) || hello.hosts.length !== 1 || hello.hosts[0] !== replicaMember) {
      throw new Error("La conexión no corresponde al primario del replica set aislado de integración.");
    }
    const marker = await database.collection<{ _id: string; purpose: string }>("environment").findOne({
      _id: "nekoverse-mongodb-integration",
      purpose: "isolated-mongodb-integration",
    });
    if (!marker) throw new Error("Falta el marcador de aislamiento de MongoDB. No se crearán colecciones de prueba.");
  }

  return { client, database, connect };
}
