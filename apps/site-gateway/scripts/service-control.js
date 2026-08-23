const { Service } = require('node-windows');
const path = require('path');

const serviceName = 'UgostiteljskiPOS-Gateway';
const action = process.argv[2];

if (!action || !['start', 'stop'].includes(action)) {
  console.error('Usage: node service-control.js [start|stop]');
  process.exit(1);
}

const svc = new Service({
  name: serviceName,
  script: path.join(__dirname, '..', 'dist', 'main.js'),
});

svc.on(action, function () {
  console.log(`${serviceName} ${action}ed`);
});

svc.on('error', function (err) {
  console.error(`Failed to ${action} ${serviceName}:`, err);
});

svc[action]();
