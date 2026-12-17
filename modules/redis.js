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

    if (!redisClient) {
        config.redisEnabled = false
        return console.warn('Error creating Redis client. Continuing without Redis.')
    }


    // Setup redis error listener
    redisClient.on('error', (err) => {
        if (!config.redisEnabled) return

        if (err.code === 'ECONNREFUSED') { // If can't connect to Redis, continue without it.
            config.redisEnabled = false
            console.warn('Redis connection refused, continuing in memory')
            redisClient.removeAllListeners()
        } else {
            console.warn('Redis client error:\n', err, '\n')
        }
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
        return undefined // Break if redis is disabled, null, or not ready. Still set the value in memory
    }

    value = JSON.stringify(value)

    if (property) {
        let foo = await redisGet(key)
        if (!foo) foo = {}
        if (typeof foo === 'object') foo[property] = value
        await redisSet(key, foo)
    } else {
        await redisClient.set(key, value)
    }

    return true // All good :)
}

/**
 * Gets a value from redis.
 * @param {string} key - The key for the value you are trying to get.
 * @param {string} [property] - (Optional) If the value for the key is an object, this gets a specific property of the value.
 * @returns {*} - Returns the value associated with the key.
 */
async function redisGet(key, property = null) {
    if (!config.redisEnabled || !redisClient || !redisClient.isReady) {
        if (property) return GlobalState[key][property]
        else return GlobalState[key]
    }

    let value

    if (property) {
        if (typeof property !== 'string') throw new Error('Property must be a string')
        else {
            let foo = await redisGet(key)
            console.log(foo)
            console.log(typeof foo)
            if (typeof foo !== 'object') throw new Error(`Fetching property from non-object with key "${key}"`)
            else if (foo[property]) value = foo[property]
            else value = undefined
        }
    }

    else {
        value = await redisClient.get(key)
        return JSON.parse(value)
    }

    return value
}

module.exports = {
    redisClient,
    initRedis,
    redisSet,
    redisGet
}