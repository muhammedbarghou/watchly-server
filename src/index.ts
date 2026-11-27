import { config } from './config';
import { createRealtimeServer } from './app';

const { httpServer } = createRealtimeServer();

httpServer.listen(config.port, () => {
  console.log(`Watchly realtime server listening on :${config.port}`);
});
