import { startServer } from '.';
import { type AceBaseLocalSettings } from '../../';

(async () => {
    try {
        const dbFile = process.argv[2]; // full path to db storage file, eg '/home/ewout/project/db.acebase/data.db'
        const settings = process.argv.slice(3).reduce((settings, arg, i, args) => {
            switch (arg.toLowerCase()) {
                case '--loglevel': settings.logLevel = args[i + 1] as AceBaseLocalSettings['logLevel']; break;
                case '--maxidletime': settings.maxIdleTime = parseInt(args[i + 1]); break;
                case '--logger': settings.loggerPluginPath = args[i + 1]; break;
                case '--socketpath': settings.socketPath = args[i + 1]; break;
                case '--recordsize': settings.createSettings.recordSize = parseInt(args[i + 1]); break;
                case '--pagesize': settings.createSettings.pageSize = parseInt(args[i + 1]); break;
                case '--maxinlinevaluesize': settings.createSettings.maxInlineValueSize = parseInt(args[i + 1]); break;
            }
            return settings;
        }, { logLevel: 'log', maxIdleTime: 5000, createSettings: {} } as { loggerPluginPath?: string, logLevel: AceBaseLocalSettings['logLevel'], maxIdleTime: number, socketPath?: string, createSettings: { recordSize?: number, pageSize?: number, maxInlineValueSize?: number } });

        await startServer(dbFile, {
            loggerPluginPath: settings.loggerPluginPath,
            logLevel: settings.logLevel,
            maxIdleTime: settings.maxIdleTime,
            socketPath: settings.socketPath,
            createSettings: settings.createSettings,
            exit: (code) => {
                process.exit(code);
            },
        });
    }
    catch (err) {
        console.error(`Start error:`, err);
        process.exit(1);
    }
})();
