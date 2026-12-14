
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');

async function ipc(channel, args=[]) {
  const body = JSON.stringify({ channel, args });
  const res = await fetch('http://127.0.0.1:8787/api/ipc', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body
  });
  return res.json();
}

(async () => {
  // Ensure runtime for workspace URL flow: we drive UI via Chrome screenshots + evaluate through chrome-remote if needed.
  // First verify settings no longer contain wsl after rebuild+restart.
  console.log('precheck done');
})();
