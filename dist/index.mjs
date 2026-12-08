import { AsyncLocalStorage } from 'node:async_hooks';
import { getOr } from 'lodash/fp';
import { S3Client, DeleteObjectCommand, GetObjectCommand, ObjectCannedACL } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Upload } from '@aws-sdk/lib-storage';
import { isUrlFromBucket, extractCredentials } from './utils.mjs';

const assertUrlProtocol = (url)=>{
    // Regex to test protocol like "http://", "https://"
    return /^\w*:\/\//.test(url);
};
const getConfig = ({ baseUrl, rootPath, s3Options, ...legacyS3Options })=>{
    if (Object.keys(legacyS3Options).length > 0) {
        process.emitWarning("S3 configuration options passed at root level of the plugin's providerOptions is deprecated and will be removed in a future release. Please wrap them inside the 's3Options:{}' property.");
    }
    const credentials = extractCredentials({
        s3Options,
        ...legacyS3Options
    });
    const config = {
        ...s3Options,
        ...legacyS3Options,
        ...credentials ? {
            credentials
        } : {}
    };
    config.params.ACL = getOr(ObjectCannedACL.public_read, [
        'params',
        'ACL'
    ], config);
    return config;
};
var index = {
    init ({ baseUrl, rootPath, s3Options, ...legacyS3Options }) {
        // TODO V5 change config structure to avoid having to do this
        const config = getConfig({
            baseUrl,
            rootPath,
            s3Options,
            ...legacyS3Options
        });
        const s3Client = new S3Client(config);
        const filePrefix = rootPath ? `${rootPath.replace(/\/+$/, '')}/` : '';
        // Le provider est un singleton partagé par toutes les requêtes. Le bucket et l'ACL
        // choisis par `setOptions` sont donc rangés dans le contexte asynchrone de l'appelant
        // (requête HTTP, tâche cron…) et non dans `config` : une requête qui passe en privé
        // ne peut plus faire partir en privé les fichiers d'une autre requête en cours,
        // et rien ne reste « collé » pour les envois suivants (ex. médiathèque de l'admin).
        const targetStorage = new AsyncLocalStorage();
        const currentBucket = ()=>targetStorage.getStore()?.bucket || config.params.Bucket;
        const currentAcl = ()=>targetStorage.getStore()?.acl || config.params.ACL;
        const getFileKey = (file)=>{
            const path = file.path ? `${file.path}/` : '';
            return `${filePrefix}${path}${file.hash}${file.ext}`;
        };
        const upload = async (file, customParams = {})=>{
            try {
                const fileKey = getFileKey(file);
                const uploadObj = new Upload({
                    client: s3Client,
                    params: {
                        Bucket: currentBucket(),
                        Key: fileKey,
                        Body: file.stream || Buffer.from(file.buffer, 'binary'),
                        ACL: currentAcl(),
                        ContentType: file.mime,
                        ...customParams
                    }
                });
                const upload = await uploadObj.done();
                if (assertUrlProtocol(upload.Location)) {
                    file.url = baseUrl ? `${baseUrl}/${fileKey}` : upload.Location;
                } else {
                    // Default protocol to https protocol
                    file.url = `https://${upload.Location}`;
                }
            } catch (e) {
                console.log(e);
            }
        };
        return {
            isPrivate () {
                return config.params.ACL === 'private';
            },
            async getSignedUrl (file, customParams) {
                // Do not sign the url if it does not come from the same bucket.
                const bucket = currentBucket();
                if (!isUrlFromBucket(file.url, bucket, baseUrl)) {
                    return {
                        url: file.url
                    };
                }
                const fileKey = getFileKey(file);
                const url = await getSignedUrl(// @ts-expect-error - TODO fix client type
                s3Client, new GetObjectCommand({
                    Bucket: bucket,
                    Key: fileKey,
                    ...customParams
                }), {
                    expiresIn: getOr(15 * 60, [
                        'params',
                        'signedUrlExpires'
                    ], config)
                });
                return {
                    url
                };
            },
            uploadStream (file, customParams = {}) {
                return upload(file, customParams);
            },
            upload (file, customParams = {}) {
                return upload(file, customParams);
            },
            delete (file, customParams = {}) {
                const command = new DeleteObjectCommand({
                    Bucket: currentBucket(),
                    Key: getFileKey(file),
                    ...customParams
                });
                return s3Client.send(command);
            },
            /**
       * Choisit le bucket et l'ACL pour la suite de l'opération en cours (même requête,
       * même tâche), sans toucher aux autres. Sans `acl`, l'ACL par défaut de la config
       * s'applique (public-read par défaut), jamais celle d'un appel précédent.
       */ setOptions (bucket, acl) {
                targetStorage.enterWith({
                    bucket: bucket || config.params.Bucket,
                    acl: acl || config.params.ACL
                });
            }
        };
    }
};

export { index as default };
//# sourceMappingURL=index.mjs.map
