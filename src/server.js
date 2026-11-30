import { app } from './app.js';
import { connectDatabase } from './config/database.js';
import { env, validateEnv } from './config/env.js';
import './models/index.js';

(async () => {
  validateEnv();
  await connectDatabase();
  app.listen(env.port, () => console.log(`API listening on port ${env.port}`));
})();
