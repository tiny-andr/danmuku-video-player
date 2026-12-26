Danmuku Video Player — third-party components and source availability

This installer bundles a prebuilt mpv executable. mpv links FFmpeg (built with
--enable-gpl --enable-version3), libass, libplacebo and fontconfig, so the
combined binary is distributed under the GNU General Public License v3.0 or
later. The full license text is in GPL-3.0.txt next to this file.

Bundled binary
  File            mpv/mpv.exe
  Version         mpv v0.42.0-101-gf92afa75c
  Build           zhongfly/mpv-winbuild, tag 2026-11-18-f92afa75cd
                  (build scripts based on shinchiro/mpv-winbuild-cmake)
  License         GPL-3.0-or-later (combined work)

Corresponding source code
  mpv          https://github.com/mpv-player/mpv/tree/f92afa75cd
  FFmpeg       https://github.com/FFmpeg/FFmpeg/tree/3a78197c4   (N-129046)
  libass       https://github.com/libass/libass
  libplacebo   https://github.com/haasn/libplacebo
  fontconfig   https://gitlab.freedesktop.org/fontconfig/fontconfig
  build scripts (exact configure flags and dependency pins)
               https://github.com/zhongfly/mpv-winbuild
               https://github.com/shinchiro/mpv-winbuild-cmake

  The tagged builds of those repositories are the exact sources used to
  produce the bundled binary. If any of them becomes unreachable, write to the
  distributor of this application and a copy will be provided on request, as
  required by GPLv3 section 6.

Other bundled components
  File                    License
  mpv/vulkan-1.dll        MIT OR Apache-2.0 (see mpv/VulkanRT-License.txt)
  mpv/mpv\fonts.conf      part of the mpv build, GPL-3.0-or-later
  mpv.com                 same binary as mpv.exe, console-subsystem wrapper
  MSVCP140.dll            Microsoft Visual C++ 2015-2022 Redistributable (x64)
  VCRUNTIME140.dll        Microsoft Visual C++ 2015-2022 Redistributable (x64)
  VCRUNTIME140_1.dll      Microsoft Visual C++ 2015-2022 Redistributable (x64)

  The three VC runtime DLLs (version 14.44.35211.0) are redistributed unmodified
  from Microsoft Visual Studio 2022 Build Tools (Microsoft.VC143.CRT). They are
  installed next to the application executable for app-local deployment, so a
  clean Windows installation without the VC++ Redistributable can still start
  the player.

The application source code itself is also GPL-3.0-or-later and is available
from the project repository.
