import { started } from '../server/index.js';
const server = await started;
if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
process.send(server.address().port);
