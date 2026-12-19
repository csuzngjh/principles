import { describe, expect, it, vi } from 'vitest';
import { runCompanionFeedbackWire } from '../../src/services/companion-feedback-stdio.js';

const fixture = vi.hoisted(() => ({find:vi.fn(), prepare:vi.fn(),send:vi.fn()}));
vi.mock('../../src/services/local-pain-journal.js', () => ({
  findManagedPainInstall: fixture.find, preparedLocalPainClock: () => 'current', prepareManagedLocalPain: fixture.prepare, sendPreparedManagedLocalPain: fixture.send,
}));
const workspace = process.platform === 'win32' ? 'C:\\synthetic' : '/synthetic';
const plan = {
  database: 'a'.repeat(64), grant: 'b'.repeat(64),
  operation: {
    version: 'pd.local-cli-pain.v1', operationKey: Date.now() + '.12345678-1234-4321-8234-123456789012',
    scope: 'c'.repeat(64), reason: 'Synthetic report', score: 80,
  },
};
async function* input(value: unknown) { yield Buffer.from(JSON.stringify(value)); }

describe('private Companion stdio, no elevated origin', () => {
  it('does not issue a plan for an unmanaged workspace or accept host/Owner fields', async () => {
    fixture.find.mockReturnValue(null);
    expect(await runCompanionFeedbackWire(input({kind:'prepare',workspace,text:'Synthetic'}))).toEqual({state:'unavailable'});
    fixture.find.mockReturnValue({});
    expect(await runCompanionFeedbackWire(input({kind:'prepare',workspace,text:'Synthetic',actor:'owner'}))).toEqual({state:'unavailable'});
    expect(fixture.prepare).not.toHaveBeenCalled();
    expect(await runCompanionFeedbackWire(input({kind:'send',workspace,plan:JSON.stringify({...plan,owner:'synthetic'})}))).toEqual({state:'unavailable'});
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it('returns a plan privately and only reports recorded after the existing writer acknowledges', async () => {
    const install = {};
    fixture.find.mockReturnValue(install);
    fixture.prepare.mockReturnValue(plan);
    const prepared = await runCompanionFeedbackWire(input({kind:'prepare',workspace,text:plan.operation.reason}));
    expect(prepared).toEqual({state:'prepared',plan:JSON.stringify(plan)});
    const request = {kind:'send',workspace,plan:JSON.stringify(plan)};
    fixture.send.mockResolvedValueOnce({state:'submit_unconfirmed'}).mockResolvedValueOnce({state:'submitted'});
    expect(await runCompanionFeedbackWire(input(request))).toEqual({state:'unconfirmed'});
    expect(await runCompanionFeedbackWire(input(request))).toEqual({state:'recorded'});
    expect(fixture.send.mock.calls).toEqual([[workspace,plan,install],[workspace,plan,install]]);
  });
});
