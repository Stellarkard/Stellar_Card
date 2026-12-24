import type { Meta, StoryObj } from '@storybook/react-vite';
import { DashboardProvider } from '../dashboard/_lib/DashboardProvider';
import { CommandPalette } from '../dashboard/_shell/CommandPalette';

const meta = {
  title: 'Components/CommandPalette',
  component: CommandPalette,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'The ⌘K quick-search dialog. Fuzzy search across dashboard routes, loaded agents and orders, and the merchant directory; arrow keys move the active option, Enter jumps, Escape closes. Modal dialog with a combobox input, aria-activedescendant selection, a focus trap and a blurred backdrop. Opens with ⌘K / Ctrl+K anywhere in the dashboard.',
      },
    },
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <DashboardProvider>
        <Story />
      </DashboardProvider>
    ),
  ],
  args: { defaultOpen: true },
} satisfies Meta<typeof CommandPalette>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The palette as it opens over the dashboard: static commands plus any loaded agents, orders and merchants. */
export const Default: Story = {};
