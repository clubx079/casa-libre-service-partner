// Creates server/py/.venv and installs the free ddgs search library into it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pyDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'py');
const venv = path.join(pyDir, '.venv');
const venvPython = process.platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python');

function findPython() {
  for (const cmd of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return cmd; } catch { /* try next */ }
  }
  return null;
}

if (!fs.existsSync(venvPython)) {
  const py = findPython();
  if (!py) { console.error('Python 3 not found. Install it from python.org to enable free LinkedIn search.'); process.exit(1); }
  console.log('Creating Python environment for the search helper…');
  execFileSync(py, ['-m', 'venv', venv], { stdio: 'inherit' });
}
console.log('Installing ddgs…');
execFileSync(venvPython, ['-m', 'pip', 'install', '-q', '--upgrade', 'ddgs'], { stdio: 'inherit' });
console.log('Search helper ready.');
