import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/hooks/useApprovalRequest', () => ({
  useApprovalRequest: () => ({
    state: 'waiting',
    verificationCode: '482173',
    message: null,
    retry: vi.fn(),
  }),
}));
vi.mock('@/utils/privateWindow', () => ({ isProbablyPrivateWindow: async () => false }));

import { WaitingForApproval } from './WaitingForApproval';

describe('WaitingForApproval', () => {
  it('names the verification code through a group, because a <p> label is ignored by readers', () => {
    render(<WaitingForApproval />);
    const group = screen.getByRole('group', { name: 'Broj za proveru' });
    expect(group).toHaveTextContent('48 21 73');
  });
});
