@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv" (
    echo Creating Python virtual environment...
    python -m venv .venv
)

call .venv\Scripts\activate.bat
echo Installing/verifying dependencies...
pip install -q -r requirements.txt

echo Starting Compilarr on http://localhost:8687 ...
python -m app
