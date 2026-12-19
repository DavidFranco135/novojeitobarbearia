@echo off
setlocal
cd /d "%~dp0"
title Novo Jeito - publicar regras de seguranca do banco
echo ============================================================
echo  Novo Jeito - regras de seguranca do banco (Firestore)
echo ============================================================
echo.
call firebase login
call firebase deploy --only firestore:rules --project financeiro-a7116
if errorlevel 1 goto :erro
echo.
echo ============================================================
echo  PRONTO. Regras publicadas.
echo ============================================================
goto :fim
:erro
echo.
echo [ERRO] Algo falhou. Copie o texto desta janela e mande para o Claude.
:fim
echo.
pause
