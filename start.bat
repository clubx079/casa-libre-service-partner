@echo off
rem One-click start: builds the UI if needed, then runs the server at http://localhost:5050
cd /d "%~dp0"
if not exist server\node_modules (cd server && call npm install && call npx playwright install chromium && cd ..)
if not exist server\py\.venv (cd server && call npm run setup:search && cd ..)
if not exist client\node_modules (cd client && call npm install && cd ..)
if not exist client\dist (cd client && call npm run build && cd ..)
start "" http://localhost:5050
cd server && call npm start
