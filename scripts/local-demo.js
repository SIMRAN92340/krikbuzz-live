import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createServer } from 'vite';
import { application, configFrom } from '../server/app.js';
import { connect } from '../server/models.js';

if (process.env.NODE_ENV === 'production') throw new Error('This walkthrough is for development.');

let mongo, service, vite, closing;
async function close() {
  if (!closing) closing = (async () => {
    await vite?.close();
    await service?.close();
    await mongoose.disconnect();
    await mongo?.stop();
  })();
  return closing;
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void close(); });

try {
  const port = Number(process.env.KRIKBUZZ_LOCAL_PORT || 5173);
  const origin = 'http://127.0.0.1:' + port;
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const config = configFrom({
    MONGO_URI: mongo.getUri('krikbuzz_local'), JWT_SECRET: randomBytes(32).toString('hex'),
    CLIENT_ORIGINS: origin, ADMIN_EMAIL: 'admin@krikbuzz.test', ADMIN_PASSWORD: 'local-walkthrough-admin'
  });
  await connect(config.mongoUri);
  service = await application(config);
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  process.env.KRIKBUZZ_DEV_API = 'http://127.0.0.1:' + service.server.address().port;
  vite = await createServer({ server: { host: '127.0.0.1', port, strictPort: true } });
  await vite.listen();
  console.log('KrikBuzz Live is ready at ' + origin + '. Local MongoDB data resets when this process stops.');
} catch (error) {
  console.error('Local walkthrough:', error.message);
  await close();
  process.exitCode = 1;
}
