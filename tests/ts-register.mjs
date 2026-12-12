// Registers the extensionless-import resolve hook for the direct-TS tests.
import {register} from 'node:module';

register('./ts-resolve-hook.mjs', import.meta.url);
