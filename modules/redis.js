const { createClient } = require('redis')
const config = require('./config')

/** @type {import('redis').RedisClientType | null} */
let redisClient = null

const GlobalState = {}

/**
 * Initializes the redis client
 */
async function initRedis() {
    console.log('Initializing Redis...')

    if (!config.redisEnabled) return console.log('Continuing without Redis')

    redisClient = config.redisEnabled ? createClient({
        url: process.env.REDIS_URL
    }) : null

    if (!redisClient) return console.error('Error creating Redis client')

    // Setup redis error listener
    redisClient.on('error', (err) => {
        console.error('Redis client error:\n', err, '\n')
    })

    await redisClient.connect()
    console.log('Connected to redis client')

    return true
}

/**
 * Sets a string value in redis, or a hash field when a property is provided.
 * @param {string} key - Name of the key you are setting
 * @param {string} value - String value to store
 * @param {string} [property] - Optional hash field to set
 * @returns {Promise<boolean|undefined>} Whether the value was set, or undefined when Redis is unavailable
 */
async function redisSet(key, value, property = null) {
    if (!config.redisEnabled || !redisClient || !redisClient.isReady) {
        if (property) GlobalState[key][property] = value
        else GlobalState[key] = value
        return undefined // Break if redis is disabled, null, or not ready. Still set the value to
    }

    if (property) {
        await redisClient.hSet(key, property, value)
            .catch((err) => {
                console.error('Redis error:', err)
                return false
            }) // Break if there is an error
    } else {
        await redisClient.set(key, value)
            .catch((err) => {
                console.error('Redis error:', err)
                return false
            }) // Break if there is an error
    }

    return true // All good :)
}

/**
 * Sets a JSON value in redis.
 * @param {string} key - Name of the key you are setting
 * @param {*} value - JSON-compatible value to store
 * @param {string} [path='$'] - JSONPath of the value to set
 * @returns {Promise<boolean|undefined>} Whether the value was set, or undefined when Redis is unavailable
 */
async function redisJsonSet(key, value, path = '$') {
    if (!config.redisEnabled || !redisClient || !redisClient.isReady) return undefined

    await redisClient.json.set(key, path, value)
    return true
}

/**
 * Gets a value from redis.
 * @param {string} key - The key for the value you are trying to get.
 * @param {string} [property] - (Optional) If the value for the key is an object, this gets a specific property of the value. Set `property` to `all` to get all the properties of `key`.
 * @returns {*} - Returns the value associated with the key.
 */
async function redisGet(key, property = null) {
    if (!config.redisEnabled || !redisClient || !redisClient.isReady) {
        if (property) return GlobalState[key][property]
        else return GlobalState[key]
    }

    let value

    if (property === 'all') {
        value = await redisClient.hGetAll(key) // If a property is included, get the property
    } else if (property) {
        if (typeof property !== 'string') throw new Error('Property must be a string')
        else value = await redisClient.hGet(key, property) // If a property is included, get the property
    }

    else value = await redisClient.get(key)

    return value
}

/**
 * Gets a JSON value from redis.
 * @param {string} key - The key for the value you are trying to get
 * @param {string} [path='$'] - Optional JSONPath to retrieve from the value
 * @returns {Promise<*|undefined>} The JSON value, or undefined when Redis is unavailable
 */
async function redisJsonGet(key, path = '$') {
    if (!config.redisEnabled || !redisClient || !redisClient.isReady) return undefined

    if (path) return redisClient.json.get(key, { path })
    return redisClient.json.get(key)
}

module.exports = {
    redisClient,
    initRedis,
    redisSet,
    redisGet,
    redisJsonSet,
    redisJsonGet
}