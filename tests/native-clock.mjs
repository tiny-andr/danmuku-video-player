#!/usr/bin/env node
// 编译运行纯媒体时钟测试；仅系统临时目录产生中间文件。
import { compileAndRun } from './helpers/msvc.mjs';

compileAndRun('native-clock', ['tests/native-clock.cpp']);
console.log('native clock: PASS');
