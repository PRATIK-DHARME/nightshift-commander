import { port, startReceiver } from './receiver.js';

const { url } = await startReceiver(port);
console.log(`Listening for POST ${url}`);
