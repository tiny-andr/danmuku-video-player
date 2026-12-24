fn main() {
    #[cfg(windows)]
    {
        // 原生弹幕层：DirectComposition + Direct2D + DirectWrite。
        // 单独编译成静态库链进主程序；C++ 只依赖系统组件，不新增运行时 DLL。
        cc::Build::new()
            .cpp(true)
            .std("c++17")
            .include("native")
            .file("native/overlay_core.cpp")
            .file("native/overlay_timeline.cpp")
            .flag("/utf-8")
            .flag("/EHsc")
            .warnings(false)
            .compile("bplayer_overlay");
        for lib in [
            "d3d11", "d3dcompiler", "dxgi", "d2d1", "dwrite", "dcomp", "windowscodecs", "ole32", "user32", "gdi32", "winmm",
        ] {
            println!("cargo:rustc-link-lib={lib}");
        }
        println!("cargo:rerun-if-changed=native/overlay_core.cpp");
        println!("cargo:rerun-if-changed=native/overlay_api.h");
        // cc 的依赖扫描不会把被 overlay_core.cpp 间接包含的纯算法头文件当成 Cargo 变更源；
        // 否则只改车道算法后 cargo 会跳过重新编译，exe 悄悄留着旧逻辑。
        println!("cargo:rerun-if-changed=native/overlay_lanes.h");
        println!("cargo:rerun-if-changed=native/overlay_clock.h");
        println!("cargo:rerun-if-changed=native/overlay_recovery.h");
        println!("cargo:rerun-if-changed=native/overlay_timeline.h");
        println!("cargo:rerun-if-changed=native/overlay_timeline.cpp");
    }
    tauri_build::build()
}
