; Close this app's process tree before Tauri's built-in CheckIfAppIsRunning macro.
; Tauri uses Restart Manager (RmShutdown); the player does not terminate on WM_ENDSESSION,
; so RmShutdown waits for its ~30 second timeout before force-killing it.
; The install/uninstall flow has already been confirmed by the user at this point.
; /T is important so the mpv child process does not keep files locked.
!macro BplayerStopRunningProcess
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /T /IM "danmuku-video-player.exe"'
  Pop $0
  Pop $1
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro BplayerStopRunningProcess
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro BplayerStopRunningProcess
!macroend
