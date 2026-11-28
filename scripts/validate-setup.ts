import { loadDeploymentConfig } from '../infra/config';
loadDeploymentConfig(process.argv[3]);
console.log('Deployment config validated.');
