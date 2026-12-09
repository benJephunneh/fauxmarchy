import { Command, Help } from 'commander';
import { setJsonMode } from './output.js';
import { registerBaseCommand } from './commands/base.js';
import { registerAgentCommands } from './commands/agents.js';
import { registerControlCommands } from './commands/control.js';
import { registerBuildCommand } from './commands/build.js';
import { registerStateCommand } from './commands/state.js';
import { registerRecipeCommand } from './commands/recipe.js';
import { registerInstallCommand } from './commands/install.js';
import { detailedHelp, OVERVIEW } from './help.js';

const program = new Command();

program
  .name('fauxmarchy')
  .description('A computer for your agent')
  .version('0.2.0')
  .option('--json', 'Output machine-readable JSON')
  .helpCommand(false)
  .configureHelp({
    formatHelp: (command, helper) => command === program
      ? `${OVERVIEW}\n`
      : Help.prototype.formatHelp.call(helper, command, helper),
  })
  // Parse --json early so subcommands can read it
  .hook('preAction', (thisCommand) => {
    setJsonMode(thisCommand.opts().json === true);
  });

const image = registerBaseCommand(program);
registerAgentCommands(program);
registerControlCommands(program);
registerBuildCommand(program, image);
registerBuildCommand(program, program, true);
registerStateCommand(program);
registerRecipeCommand(program);
registerInstallCommand(program);

program
  .command('help [topic...]')
  .description('Display detailed offline guidance')
  .action((topics: string[]) => console.log(detailedHelp(topics)));

// The short command aliases are intentionally normalized before Commander sees
// them. This supports both `fauxmarchy -c dev -o` and the long vocabulary while
// leaving -o/-l as create options once the create command is selected.
const commandAliases: Record<string, string> = {
  '-c': 'create', '-l': 'load', '-o': 'open', '-u': 'unload', '-s': 'status',
};
const argv = [...process.argv];
for (let i = 2; i < argv.length; i++) {
  if (argv[i] === '--json') continue;
  const replacement = commandAliases[argv[i]];
  if (replacement) {
    argv[i] = replacement;
    break;
  }
  if (argv[i] === '--version' || argv[i] === '-h' || argv[i] === '--help') break;
  if (!argv[i].startsWith('-')) break;
}

program.parse(argv);
