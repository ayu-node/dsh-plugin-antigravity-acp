import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');

/** 插件唯一版本号事实来源（直接读取 package.json） */
export const PLUGIN_VERSION = JSON.parse(readFileSync(PKG_PATH, 'utf8')).version;
