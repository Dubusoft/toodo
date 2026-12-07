; Hooks for Tauri's NSIS installer (bundle.windows.nsis.installerHooks).
;
; The app installs the local Toodo server with the release's own `toodo init`, to
; %LOCALAPPDATA%\Programs\toodo, and the server keeps running without the app. Uninstalling
; the app leaves it alone unless the person asks, here, to remove it too.

!macro NSIS_HOOK_PREUNINSTALL
  ; Ask only on an uninstall a person runs: not silent (/S), not passive (/P), and not the
  ; updater replacing the app (/UPDATE, $UpdateMode).
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
  ${AndIf} ${FileExists} "$LOCALAPPDATA\Programs\toodo\bin\toodo.exe"
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
      "Also remove the local Toodo server?$\r$\n$\r$\nIts data stays, so installing it again picks it up." \
      /SD IDNO IDNO toodo_keep_server
      ; `toodo uninstall` without --purge keeps the data directory.
      DetailPrint "Removing the local Toodo server"
      nsExec::ExecToLog '"$LOCALAPPDATA\Programs\toodo\bin\toodo.exe" uninstall'
      Pop $0
      ${If} $0 <> 0
        DetailPrint "toodo uninstall exited with $0; the server may still be installed"
      ${EndIf}
    toodo_keep_server:
  ${EndIf}
!macroend
