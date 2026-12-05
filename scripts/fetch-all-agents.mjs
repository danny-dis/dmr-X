#!/usr/bin/env node
/**
 * Simple proxy to fetch all agents from gateway
 */

import http from 'http';

const GATEWAY_URL = 'http://127.0.0.1:47113';

async function fetchAllAgents() {
    const allAgents = [];
    let page = 1;
    const pageSize = 100;

    while (page < 50) {
        const url = `${GATEWAY_URL}/v1/agents?page=${page}&page_size=${pageSize}`;

        const result = await new Promise((resolve, reject) => {
            http.get(url, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(data));
                    } catch (e) {
                        reject(e);
                    }
                });
            }).on('error', reject);
        });

        const items = result.items || [];
        if (items.length === 0) break;

        allAgents.push(...items);
        console.log(`  Page ${page}: ${items.length} agents (total: ${allAgents.length})`);

        if (items.length < pageSize) break;
        page++;
    }

    return allAgents;
}

async function main() {
    console.log('Fetching all agents...\n');
    const agents = await fetchAllAgents();
    console.log(`\nTotal: ${agents.length} agents`);

    // Group by category
    const byCategory = {};
    agents.forEach(a => {
        const cat = a.category || 'unknown';
        byCategory[cat] = byCategory[cat] || 0;
        byCategory[cat]++;
    });

    console.log('\nBy Category:');
    Object.entries(byCategory)
        .sort((a, b) => b[1] - a[1])
        .forEach(([cat, count]) => {
            console.log(`  ${cat.padEnd(25)} ${count}`);
        });
}

main().catch(console.error);
