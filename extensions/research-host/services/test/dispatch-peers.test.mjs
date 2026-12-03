import * as dispatch from '../research-dispatch-service.mjs';
import { dispatchPeerContract } from '../../../releases/harness-0.20-ee2e0e0/tests/fixtures/dispatch-peer-contract.mjs';
dispatchPeerContract(dispatch, 'host dispatch');
