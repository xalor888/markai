/**
 * ── 点击宠物时的状态回应 ──
 *
 * 按当前真实状态给出简短、直白的回应，同状态按 seed 轮转，不做随机。
 */
import type { PetState } from './mood';

type Lines = Partial<Record<PetState, string[]>>;

const LINES: Lines = {
  sleeping: ['休眠中，操作页面即唤醒', '暂无任务，按 ⌘K 可快速搜索'],
  idle: ['待机中，可直接在右侧发起整理', '按 ⌘K 可搜索书签、文件夹或操作'],
  listening: ['正在等待你的输入或确认', '输入指令后按 Enter 发送'],
  thinking: ['正在等待模型返回', '正在生成处理方案'],
  working: ['正在执行书签操作', '操作完成后可在聊天栏顶部撤销'],
  talking: ['正在输出回复', '稍等，回复即将完成'],
  happy: ['刚才的操作已完成', '可在整理记录查看变动明细'],
  worried: ['有待确认的删除提议，点顶栏查看', '删除前需要你在清单里确认'],
  error: ['刚才的操作失败，可查看错误说明重试', '可在设置 → 健康检查排查连接'],
};

const FALLBACK_LINE = '待机中';
const FALLBACK = [FALLBACK_LINE];

export function pickPokeLine(state: PetState, seed: number): string {
  const pool = LINES[state] ?? FALLBACK;
  const i = ((seed % pool.length) + pool.length) % pool.length;
  return pool[i] ?? FALLBACK_LINE;
}
