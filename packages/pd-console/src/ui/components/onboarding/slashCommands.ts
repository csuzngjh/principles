/** Supported OpenClaw chat commands and terminal entry points shown on the welcome page. */

export interface SlashCommand {
  name: string;
  alias?: string;
  descriptionKey: string;
}

export const ONBOARDING_SLASH_COMMANDS: SlashCommand[] = [
  { name: '/pd-init', alias: '/pdi', descriptionKey: 'pages.welcome.step3.commandDescriptions.pdInit' },
  { name: '/pd-help', alias: '/pdh', descriptionKey: 'pages.welcome.step3.commandDescriptions.pdHelp' },
  { name: 'pd health --json', descriptionKey: 'pages.welcome.step3.commandDescriptions.pdHealth' },
  { name: 'pd console open', descriptionKey: 'pages.welcome.step3.commandDescriptions.pdConsole' },
];
