const { createClient } = require('redis')
const config = require('./config')

/** @type {import('redis').RedisClientType | null} */
let redisClient = null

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
 * Set a key-value pair with redis. The value is set in the JSON syntax.
 * @param {string} key - Name of the key you are setting
 * @param {*} value - Value that is set
 * @param {string} [property] - (Optional) Specifies the property of the key to set the value to.
 * @returns {boolean} - Returns the function's success.
 */
async function redisSet(key, value, property = null) {
    if (!config.redisEnabled || !redisClient || !redisClient.isReady) return undefined // Break if redis is disabled, null, or not ready

    if (property) {
        await redisClient.hSet(key, property, value)
            .catch((err) => {
                console.error('Redis error:', err)
                return false
            }) // Break if there is an error
    } else {
        await redisClient.json.set(key, '$', value)
            .catch((err) => {
                console.error('Redis error:', err)
                return false
            }) // Break if there is an error
    }

    return true // All good :)
}

/**
 * Gets a value from redis.
 * @param {string} key - The key for the value you are trying to get.
 * @param {string} [property] - (Optional) If the value for the key is an object, this gets a specific property of the value. Set `property` to `all` to get all the properties of `key`.
 * @returns {*} - Returns the value associated with the key.
 */
async function redisGet(key, property = null) {
    if (!config.redisEnabled || !redisClient || !redisClient.isReady) return undefined // Break if redis is disabled, null, or not ready

    let value

    if (property === 'all') {
        value = await redisClient.hGetAll(key) // If a property is included, get the property
    } else if (property) {
        if (typeof property !== 'string') throw new Error('Property must be a string')
        else value = await redisClient.hGet(key, property) // If a property is included, get the property
    }

    else value = await redisClient.get(key)

    return JSON.parse(value)
}

module.exports = {
    redisClient,
    initRedis,
    redisSet,
    redisGet
}