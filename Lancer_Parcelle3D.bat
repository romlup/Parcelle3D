@echo off
setlocal
title Parcelle3D - IGN LiDAR HD vers Twinmotion
cd /d "%~dp0"

echo ============================================================
echo   Parcelle3D - IGN LiDAR HD vers Twinmotion (Windows)
echo ============================================================
echo.
echo Dossier : %CD%
echo.

rem 1. Verifier que l'archive ZIP a bien ete decompressee
if not exist "server.py" goto :err_not_extracted
if not exist "requirements.txt" goto :err_not_extracted
if not exist "app_static\index.html" goto :err_not_extracted

rem 2. Detecter un vrai Python 3.10+ (evite le faux alias Microsoft Store)
set "PY_CMD="

py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 2)" >nul 2>&1
if not errorlevel 1 set "PY_CMD=py -3"
if defined PY_CMD goto :python_found

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 2)" >nul 2>&1
if not errorlevel 1 set "PY_CMD=python"
if defined PY_CMD goto :python_found

python3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 2)" >nul 2>&1
if not errorlevel 1 set "PY_CMD=python3"
if defined PY_CMD goto :python_found

if exist "%LocalAppData%\Programs\Python\Python312\python.exe" set PY_CMD="%LocalAppData%\Programs\Python\Python312\python.exe"
if defined PY_CMD goto :python_found
if exist "%LocalAppData%\Programs\Python\Python313\python.exe" set PY_CMD="%LocalAppData%\Programs\Python\Python313\python.exe"
if defined PY_CMD goto :python_found
if exist "%LocalAppData%\Programs\Python\Python311\python.exe" set PY_CMD="%LocalAppData%\Programs\Python\Python311\python.exe"
if defined PY_CMD goto :python_found
if exist "%LocalAppData%\Programs\Python\Python310\python.exe" set PY_CMD="%LocalAppData%\Programs\Python\Python310\python.exe"
if defined PY_CMD goto :python_found
if exist "%LocalAppData%\Programs\Python\Python314\python.exe" set PY_CMD="%LocalAppData%\Programs\Python\Python314\python.exe"
if defined PY_CMD goto :python_found
if exist "C:\Python312\python.exe" set PY_CMD="C:\Python312\python.exe"
if defined PY_CMD goto :python_found
if exist "C:\Python313\python.exe" set PY_CMD="C:\Python313\python.exe"
if defined PY_CMD goto :python_found
if exist "C:\Python311\python.exe" set PY_CMD="C:\Python311\python.exe"
if defined PY_CMD goto :python_found
if exist "C:\Python310\python.exe" set PY_CMD="C:\Python310\python.exe"
if defined PY_CMD goto :python_found

goto :err_no_python

:python_found
echo Python detecte : %PY_CMD%
%PY_CMD% --version
echo.

rem 3. Creer l'environnement virtuel si absent
if exist ".venv\Scripts\python.exe" goto :check_deps
echo [1/2] Creation de l'environnement virtuel .venv ...
%PY_CMD% -m venv .venv
if errorlevel 1 goto :err_venv
echo.

:check_deps
rem 4. Verifier que toutes les bibliotheques sont bien installees
".venv\Scripts\python.exe" -c "import fastapi, uvicorn, numpy, scipy, PIL, shapely, pyproj, mapbox_earcut" >nul 2>&1
if not errorlevel 1 goto :deps_ok

echo [2/2] Installation des dependances - premiere fois uniquement, 30 a 90 s ...
".venv\Scripts\python.exe" -m pip install --upgrade pip --disable-pip-version-check
".venv\Scripts\python.exe" -m pip install --prefer-binary --disable-pip-version-check -r requirements.txt
if errorlevel 1 goto :err_pip
echo.
goto :start_server

:deps_ok
echo Environnement Python et dependances prets.
echo.

:start_server
rem 5. Choisir un port libre (8000 par defaut)
set "PORT=8000"
".venv\Scripts\python.exe" -c "import socket, sys; s=socket.socket(); r=s.connect_ex(('127.0.0.1', 8000)); s.close(); sys.exit(1 if r==0 else 0)" >nul 2>&1
if not errorlevel 1 goto :launch
echo Le port 8000 est deja occupe. Verification si Parcelle3D tourne deja...
".venv\Scripts\python.exe" -c "import urllib.request, sys; d=urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=2).read(); sys.exit(0 if b'Parcelle3D' in d else 1)" >nul 2>&1
if not errorlevel 1 goto :already_running
set "PORT=8005"

:launch
echo ============================================================
echo   Serveur en cours de demarrage : http://127.0.0.1:%PORT%
echo   Laissez cette fenetre ouverte pendant l'utilisation.
echo   Fermez cette fenetre pour arreter Parcelle3D.
echo ============================================================
echo.

start "" /b cmd /c "ping -n 4 127.0.0.1 >nul & start http://127.0.0.1:%PORT%"
".venv\Scripts\python.exe" -m uvicorn server:app --host 127.0.0.1 --port %PORT%

echo.
echo [INFO] Le serveur Parcelle3D s'est arrete.
pause
exit /b 0

:already_running
echo Parcelle3D est deja en cours d'execution sur http://127.0.0.1:8000
echo Ouverture du navigateur...
start "" "http://127.0.0.1:8000"
pause
exit /b 0

:err_not_extracted
echo [ERREUR] Fichiers manquants : server.py ou app_static introuvable.
echo Vous avez peut-etre lance le script directement depuis l'interieur du ZIP.
echo Faites clic droit sur Parcelle3D_Windows.zip puis "Extraire tout...",
echo ouvrez le dossier extrait et relancez Lancer_Parcelle3D.bat.
echo.
pause
exit /b 1

:err_no_python
echo [ERREUR] Python 3.10 ou plus recent est introuvable sur cet ordinateur.
echo.
echo 1. Telechargez Python 3.12 sur : https://www.python.org/downloads/
echo 2. Pendant l'installation, cochez "Add python.exe to PATH".
echo 3. Relancez Lancer_Parcelle3D.bat.
echo.
pause
exit /b 1

:err_venv
echo [ERREUR] Impossible de creer l'environnement virtuel .venv.
echo Verifiez que vous avez les droits d'ecriture dans ce dossier
echo (evitez "C:\Program Files", preferez "C:\Outils\parcelle3d").
echo.
pause
exit /b 1

:err_pip
echo.
echo [ERREUR] Echec de l'installation des dependances Python.
echo Verifiez votre connexion Internet. Si le dossier .venv existe deja,
echo supprimez-le puis relancez ce fichier.
echo (Recommande : Python 3.12 si une version tres recente manque de paquets.)
echo.
echo Vous pouvez copier-coller le message d'erreur ci-dessus pour aide.
echo.
pause
exit /b 1
