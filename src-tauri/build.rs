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
            .flag("/utf-8")
            .flag("/EHsc")
            .warnings(false)
            .compile("bplayer_overlay");
        for lib in [
            "d3d11", "dxgi", "d2d1", "dwrite", "dcomp", "ole32", "user32", "gdi32", "winmm",
        ] {
            println!("cargo:rustc-link-lib={lib}");
        }
        println!("cargo:rerun-if-changed=native/overlay_core.cpp");
        println!("cargo:rerun-if-changed=native/overlay_api.h");
    }
    tauri_build::build()
}
