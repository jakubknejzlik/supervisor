// Use the pinned SST naming implementation, including every truncation branch.
import { prefixName } from '../.sst/platform/src/components/naming';
export const supervisorWorkerName = 'Supervisor';
export const supervisorScriptName = () => prefixName(54, `${supervisorWorkerName}Script`).toLowerCase();
