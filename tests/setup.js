const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

let mongo;

// Llamado desde cada test file con `setupTestDb()` antes de los describe.
function setupTestDb() {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    // El driver de mongodb (7.6 o mayor) carga `os` con import(), que Jest no permite: sin esto
    // la conexión nunca se completa. Fuera de Jest no hace falta (NODE-7832).
    await mongoose.connect(mongo.getUri(), { runtimeAdapters: { os: require('os') } });
  });

  afterEach(async () => {
    for (const c of Object.values(mongoose.connection.collections)) {
      await c.deleteMany({});
    }
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });
}

module.exports = { setupTestDb };
