// THROWAWAY CONTROL for roadmap 14.2 — never merge.
// Deliberately tainted sinks so the CodeQL advanced-setup workflow must raise
// alerts on this control pull request.
const express = require('express');
const { exec } = require('child_process');
const fs = require('fs');

const app = express();

app.get('/control/command', (req, res) => {
  exec(req.query.cmd, (error, stdout) => {
    res.type('text/plain').send(error ? String(error) : stdout);
  });
});

app.get('/control/eval', (req, res) => {
  res.type('text/plain').send(String(eval(req.query.code)));
});

app.get('/control/read', (req, res) => {
  res.type('text/plain').send(fs.readFileSync(req.query.file, 'utf8'));
});

module.exports = app;
