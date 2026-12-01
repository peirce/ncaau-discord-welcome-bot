@echo off
cd /d C:\Main\activism\NCAAU\discord_bot\ncaau-discord-welcome-bot
node --env-file=.env ncaau-discord-welcome-bot.js
if errorlevel 1 pause