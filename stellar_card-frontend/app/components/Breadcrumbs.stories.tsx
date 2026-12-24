import type { Meta, StoryObj } from '@storybook/react-vite';
import { Breadcrumbs } from './Breadcrumbs';

const meta: Meta<typeof Breadcrumbs> = {
  title: 'Components/Breadcrumbs',
  component: Breadcrumbs,
  tags: ['autodocs'],
  parameters: {
    backgrounds: {
      default: 'dark',
    },
  },
};

export default meta;
type Story = StoryObj<typeof Breadcrumbs>;

export const TwolevelPath: Story = {
  render: () => (
    <div style={{ padding: '1rem', background: 'var(--bg)' }}>
      <Breadcrumbs />
    </div>
  ),
  parameters: {
    nextjs: {
      navigation: {
        pathname: '/dashboard/overview',
      },
    },
  },
};

export const DeepPath: Story = {
  render: () => (
    <div style={{ padding: '1rem', background: 'var(--bg)' }}>
      <Breadcrumbs />
    </div>
  ),
  parameters: {
    nextjs: {
      navigation: {
        pathname: '/dashboard/agents/agent-123/settings',
      },
    },
  },
};

export const WithOverrides: Story = {
  render: () => (
    <div style={{ padding: '1rem', background: 'var(--bg)' }}>
      <Breadcrumbs
        overrides={{
          agents: { label: 'All Agents', href: '/dashboard/agents' },
          'agent-123': { label: 'Test Agent' },
        }}
      />
    </div>
  ),
  parameters: {
    nextjs: {
      navigation: {
        pathname: '/dashboard/agents/agent-123/settings',
      },
    },
  },
};

export const PlatformSectionIndex: Story = {
  render: () => (
    <div style={{ padding: '1rem', background: 'var(--bg)' }}>
      <Breadcrumbs />
    </div>
  ),
  parameters: {
    nextjs: {
      navigation: {
        pathname: '/dashboard/platform',
      },
    },
  },
};

export const DeepPlatformPath: Story = {
  render: () => (
    <div style={{ padding: '1rem', background: 'var(--bg)' }}>
      <Breadcrumbs />
    </div>
  ),
  parameters: {
    nextjs: {
      navigation: {
        pathname: '/dashboard/platform/treasury',
      },
    },
  },
};

// Long trail in a narrow box: middle crumbs squeeze with an ellipsis
// while the final crumb stays pinned — the mobile truncation behavior
// (no horizontal scrollbar, current page always visible).
export const LongPathTruncatesOnMobile: Story = {
  render: () => (
    <div
      style={{
        padding: '1rem',
        background: 'var(--bg)',
        width: 260,
        resize: 'horizontal',
        overflow: 'auto',
        border: '1px solid var(--border)',
      }}
    >
      <Breadcrumbs />
    </div>
  ),
  parameters: {
    nextjs: {
      navigation: {
        pathname: '/dashboard/platform/margins/fee-configs/usd-standard-regional',
      },
    },
  },
};
