; NSIS hooks for the Windows installer (bundle.windows.nsis.installerHooks).
;
; The `lume` command ships as bin\lume.exe. `lume --add-to-path` adds that
; folder to the current user's PATH (HKCU\Environment) and notifies running
; shells; `lume --remove-from-path` takes it out again before the uninstaller
; deletes the files. The PATH editing itself is Rust code in the command, so it
; has unit tests and is shared with Lume's "Install 'lume' Command" action.
;
; nsExec runs the command without flashing a console window. The exit code is
; informational: PATH is a convenience, so a locked-down registry must not make
; the installation fail.

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "lume: adding the command to PATH"
  nsExec::Exec '"$INSTDIR\bin\lume.exe" --add-to-path'
  Pop $0
  DetailPrint "lume: --add-to-path exit $0"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "lume: removing the command from PATH"
  nsExec::Exec '"$INSTDIR\bin\lume.exe" --remove-from-path'
  Pop $0
  DetailPrint "lume: --remove-from-path exit $0"
!macroend
