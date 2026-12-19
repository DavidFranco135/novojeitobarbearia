@echo off
setlocal
cd /d "%~dp0"
title Novo Jeito - publicar funcoes (automacoes) no Firebase
echo ============================================================
echo  Novo Jeito - publicar as funcoes no Firebase
echo ============================================================
echo.
if exist functions\node_modules goto :deps_ok
echo Instalando dependencias das funcoes...
call npm --prefix functions install
if errorlevel 1 goto :erro
:deps_ok

echo Login no Firebase (entre com a conta dona do projeto financeiro-a7116)...
call firebase login
echo.

echo Chave do Asaas no servidor (Secret Manager)...
call firebase functions:secrets:get ASAAS_API_KEY --project financeiro-a7116 >nul 2>&1
if not errorlevel 1 goto :chave_ok
echo   Copiando a chave atual do Asaas para o servidor (nao aparece na tela)...
powershell -NoProfile -Command "try { $r = Invoke-RestMethod 'https://firestore.googleapis.com/v1/projects/financeiro-a7116/databases/(default)/documents/config/main?key=AIzaSyDx2p5tkMaeAjL6WrHNxFvK7rKZ77iFZ4w'; $k = $r.fields.asaasKey.stringValue; if ($k) { [IO.File]::WriteAllText($env:TEMP + '\nj_asaas.txt', $k.Trim()) } } catch {}"
if exist "%TEMP%\nj_asaas.txt" goto :chave_arquivo
echo.
echo   Nao achei a chave no sistema. Cole a chave do Asaas e aperte Enter:
call firebase functions:secrets:set ASAAS_API_KEY --project financeiro-a7116
if errorlevel 1 goto :erro
goto :chave_ok
:chave_arquivo
call firebase functions:secrets:set ASAAS_API_KEY --project financeiro-a7116 --data-file "%TEMP%\nj_asaas.txt"
set ERR=%errorlevel%
del "%TEMP%\nj_asaas.txt" >nul 2>&1
if not "%ERR%"=="0" goto :erro
:chave_ok
echo   Chave do Asaas OK.
echo.

echo Publicando... As tarefas agendadas antigas sao apagadas automaticamente
echo e substituidas pelo "agendadorAutomacoes" (mesmos horarios).
call firebase deploy --only functions --project financeiro-a7116 --force
if errorlevel 1 goto :erro
echo.
echo ============================================================
echo  PRONTO. Funcoes do Novo Jeito publicadas.
echo ============================================================
goto :fim
:erro
echo.
echo [ERRO] Algo falhou. Copie o texto desta janela e mande para o Claude.
:fim
echo.
pause
