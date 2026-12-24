#!/usr/bin/env node
// 编译运行纯时间轴测试；仅系统临时目录产生中间文件。
import { compileAndRun } from './helpers/msvc.mjs';

const args = process.argv.slice(2);
compileAndRun('native-timeline', ['tests/native-timeline.cpp', 'src-tauri/native/overlay_timeline.cpp'], {
  runArgs: args,
});
console.log('native timeline: PASS');
