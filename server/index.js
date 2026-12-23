import mongoose from 'mongoose';
import { application, configFrom } from './app.js';
import { connect } from './models.js';

try {
  const config = configFrom(process.env);
  await connect(config.mongoUri);
  const service = await application(config);
  service.server.listen(config.port, process.env.HOST || '0.0.0.0', () => {
    console.log('KrikBuzz API listening on port ' + config.port);
  });
  let shuttingDown = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        await service.close();
        await mongoose.disconnect();
      } catch (error) {
        console.error('Shutdown:', error.name);
        process.exitCode = 1;
      }
    });
  }
} catch (error) {
  // console.error('Startup failed:', error.name === 'ZodError' ? error.issues.map((issue) => issue.message).join(' ') :
  //   error.name === 'MongoServerSelectionError' ? 'MongoDB is unreachable. Check MONGO_URI and the network allowlist.' :
  //     error.name);
  console.error('Startup failed:', error);
  await mongoose.disconnect();
  process.exitCode = 1;
}
