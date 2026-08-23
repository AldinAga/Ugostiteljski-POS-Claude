const { Service } = require('node-windows');
const path = require('path');

const serviceName = 'UgostiteljskiPOS-Gateway';

const svc = new Service({
  name: serviceName,
  script: path.join(__dirname, '..', 'dist', 'main.js'),
});

svc.on('uninstall', function () {
  console.log(`${serviceName} uninstalled successfully`);
});

svc.on('error', function (err) {
  console.error(`Failed to uninstall ${serviceName}:`, err);
});

console.log(`Uninstalling ${serviceName}...`);
svc.uninstall();
