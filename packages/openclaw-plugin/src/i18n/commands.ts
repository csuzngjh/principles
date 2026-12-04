/**
 * Command internationalization module.
 * Provides localized descriptions for all plugin commands.
 */

export type SupportedLanguage = 'zh' | 'en';

/**
 * Normalize language code to supported language.
 * Handles variants like zh-CN, zh-TW, en-US, etc.
 * @param lang - Language code (e.g., 'zh-CN', 'en-US', 'zh', 'en')
 * @returns Normalized language ('zh' or 'en')
 */
export function normalizeLanguage(lang: string): SupportedLanguage {
  if (lang.toLowerCase().startsWith('zh')) return 'zh';
  return 'en';
}

export const commandDescriptions: Record<string, Record<SupportedLanguage, string>> = {
  'pd-init': {
    zh: '访谈并输出 Principle Context 三节草案（不写文件）',
    en: 'Interview and draft the 3-section Principle Context (no file writes)'
  },
  'pd-bootstrap': {
    zh: '扫描环境工具并建议升级',
    en: 'Scan environment tools and suggest upgrades'
  },
  'pd-research': {
    zh: '研究工具升级方案',
    en: 'Research tool upgrade solutions'
  },
  'pd-help': {
    zh: '显示所有命令和使用指南',
    en: 'Show all commands and usage guide'
  },
};

/**
 * Get localized command description.
 * @param name - Command name (e.g., 'pd-init')
 * @param lang - Language code (e.g., 'zh-CN', 'en-US', 'zh', 'en')
 * @returns Localized description or fallback to English then command name
 */
export function getCommandDescription(name: string, lang: string): string {
  const normalizedLang = normalizeLanguage(lang);
  const descriptions = commandDescriptions[name];
  if (!descriptions) {
    return name;
  }
  return descriptions[normalizedLang] || descriptions.en || name;
}

/**
 * Get all command descriptions for a language.
 * @param lang - Language code (e.g., 'zh-CN', 'en-US', 'zh', 'en')
 * @returns Object mapping command names to descriptions
 */
export function getAllCommandDescriptions(lang: string): Record<string, string> {
  const normalizedLang = normalizeLanguage(lang);
  const result: Record<string, string> = {};
  for (const [name, descriptions] of Object.entries(commandDescriptions)) {
    result[name] = descriptions[normalizedLang] || descriptions.en || name;
  }
  return result;
}
