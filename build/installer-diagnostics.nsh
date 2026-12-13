; Installed by build/installer.nsh through the standard electron-builder include.
; Keep its installer.nsi entry point, uninstaller signing and artifact checks.
; Only these two includes lack a callback at the individual retry boundary.
!addincludedir "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis"
!cd "${BUILD_RESOURCES_DIR}\nsis"

!macro CLAWD_INCLUDE_WITH_DIAGNOSTICS TEMPLATE
  !tempfile CLAWD_INSTRUMENTED
  !system 'node instrument.cjs "${TEMPLATE}" "${CLAWD_INSTRUMENTED}"' = 0
  !include "${CLAWD_INSTRUMENTED}"
  !delfile "${CLAWD_INSTRUMENTED}"
  !undef CLAWD_INSTRUMENTED
!macroend

; ExecWait only sets a usable exit code if process creation succeeded. Preserve
; NSIS's error flag for the template's original TryInPlace / DoesNotExist jumps.
!macro CLAWD_UNINSTALL_ATTEMPT LAUNCHER
  ${if} ${errors}
    !insertmacro CLAWD_INSTALL_LOG "stage=remove-old scope=$rootKey attempt=$R5 via=${LAUNCHER} result=launch-failed"
    SetErrors
  ${else}
    !insertmacro CLAWD_INSTALL_LOG "stage=remove-old scope=$rootKey attempt=$R5 via=${LAUNCHER} exit=$R0"
  ${endif}
!macroend

Var clawdLogHandle
Var clawdLogError
Var clawdLogLine

; Open lazily on the first diagnostic, once per installer process. CREATE_NEW
; never overwrites a prior file, including a link in a user-controlled cache.
; Close on process exit (including Quit). Nothing is uploaded or sent to stdout.
Function ClawdInstallLog
  IfErrors 0 +3
    StrCpy $clawdLogError 1
    Goto clawd_log_begin
  StrCpy $clawdLogError 0
  clawd_log_begin:
  Pop $clawdLogLine
  Push $0
  Push $1
  Push $2
  ${if} $clawdLogHandle == ""
    StrCpy $clawdLogHandle -1
    ; Match the cache location used by the upstream installer.nsh.
    ${if} $installMode == "all"
      SetShellVarContext current
    ${endif}
    StrCpy $0 "$LOCALAPPDATA"
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
    ${if} $0 == ""
      Goto clawd_log_done
    ${endif}
    ${GetParent} "$0\${APP_INSTALLER_STORE_FILE}" $0
    ClearErrors
    CreateDirectory "$0"
    IfErrors clawd_log_done
    System::Call 'kernel32::GetCurrentProcessId() i.r1'
    System::Call 'kernel32::GetTickCount() i.r2'
    System::Call 'kernel32::CreateFileW(w "$0\install-$1-$2.log", i 0x40000000, i 1, p 0, i 1, i 0x80, p 0) p.r0'
    StrCpy $clawdLogHandle $0
    ${if} $clawdLogHandle == -1
      Goto clawd_log_done
    ${endif}
    StrCpy $1 "interactive"
    IfSilent 0 +2
      StrCpy $1 "silent"
    StrCpy $2 "install"
    ${if} ${isUpdated}
      StrCpy $2 "update"
    ${endif}
    FileWriteUTF16LE /BOM $clawdLogHandle "version=${VERSION} mode=$installMode ui=$1 action=$2 path=$INSTDIR$\r$\n"
  ${endif}
  ${if} $clawdLogHandle != -1
    FileWriteUTF16LE $clawdLogHandle "$clawdLogLine$\r$\n"
  ${endif}
  clawd_log_done:
  Pop $2
  Pop $1
  Pop $0
  ClearErrors
  ${if} $clawdLogError == 1
    SetErrors
  ${endif}
FunctionEnd
