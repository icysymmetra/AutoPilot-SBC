// Loaded only by the contract runner. An unexpected network attempt is a test
// infrastructure failure even when production code catches the thrown error.
let attempts = 0;
function deny() {
  attempts++;
  throw Error('Solver contract tests are offline. Supply a frozen fixture or an explicit fake transport.');
}
globalThis.fetch = async () => deny();
for (const name of ['node:http', 'node:https']) {
  const module = require(name); module.request = deny; module.get = deny;
}
process.on('exit', () => {
  if (attempts) { process.stderr.write(`OFFLINE VIOLATION: ${attempts} unexpected network attempts\n`); process.exitCode = 2; }
});
