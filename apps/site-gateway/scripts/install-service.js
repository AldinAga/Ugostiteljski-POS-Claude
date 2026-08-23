const { Service } = require('node-windows');
const path = require('path');

const serviceName = 'UgostiteljskiPOS-Gateway';
const description = 'Local site gateway service for Ugostiteljski POS system';

const scriptPath = path.join(__dirname, '..', 'dist', 'main.js');

const svc = new Service({
  name: serviceName,
  description: description,
  script: scriptPath,
  nodeOptions: ['--harmony', '--max_old_space_size=4096'],
});

svc.on('install', function () {
  console.log(`${serviceName} installed successfully`);
  svc.start();
});

svc.on('start', function () {
  console.log(`${serviceName} started`);
});

svc.on('error', function (err) {
  console.error(`Failed to install ${serviceName}:`, err);
});

console.log(`Installing ${serviceName}...`);
svc.install();
