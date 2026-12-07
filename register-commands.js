// register-commands.js
require('dotenv').config({ path: '.env.local' });

const token = process.env.DISCORD_BOT_TOKEN;
const applicationId = process.env.DISCORD_APPLICATION_ID;

const commands = [
  //#region Administrator Testing Commands
  {
    name: 'ping',
    description: 'Test Bot & Database latency.',
  },

  //#endregion


  //#region FM 

  {
    name: 'fm',
    description: 'Displays your current scrobbled track.',
    options: [
      {
        name: 'username',
        description: 'A specific Last.fm username to look up.',
        type: 3, // STRING
        required: false,
      },
      {
        name: 'youtube_scrobble',
        description: "Applies a fix for scrobbles from YouTube 'Topic' channels. (Default: On)",
        type: 5, // BOOLEAN
        required: false,
      },
    ],
  },
  //#endregion

  //#region Cover
  {
    name: 'cover',
    description: 'Displays album art. Searches for an album or shows your last played track.',
    options: [
      {
        name: 'search',
        description: 'search for an album on last.fm.',
        type: 3, // STRING
        required: false,
      },
      {
        name: 'youtube_scrobble',
        description: "Applies a fix for scrobbles from YouTube 'Topic' channels. (Default: On)",
        type: 5, // BOOLEAN
        required: false,
      },
    ],
  },
  //#endregion

  

  //#region Chart
  {
    name: 'chart',
    description: 'Generates a grid of your most listened to albums.',
    options: [
      {
        name: 'size',
        description: 'The dimensions of the chart grid (default: 3x3).',
        type: 3, // STRING
        required: false,
        choices: [
          { name: '3x3 (Default)', value: '3x3' },
          { name: '4x4', value: '4x4' },
          { name: '5x5', value: '5x5' },
          { name: '8x5', value: '8x5' },
          { name: '10x10', value: '10x10' },
          { name: '4x8', value: '4x8' },
          { name: '15x6', value: '15x6' },
        ]
      },
      {
        name: 'period',
        description: 'The time period for the chart (default: 7day).',
        type: 3, // STRING
        required: false,
        choices: [
          { name: 'Last 7 Days', value: '7day' },
          { name: '1 Month', value: '1month' },
          { name: '3 Months', value: '3month' },
          { name: '6 Months', value: '6month' },
          { name: '1 Year', value: '12month' },
          { name: 'Overall', value: 'overall' },
        ]
      },
      {
        name: 'user',
        description: 'The Last.fm username to generate the chart for.',
        type: 3, // STRING
        required: false
      },
      {
        name: 'labelling',
        description: 'How to display album names (default: No Names).',
        type: 3, // STRING
        required: false,
        choices: [
          { name: 'No Names (Default)', value: 'no_names' },
          { name: 'Topster Style', value: 'topster' },
          { name: 'Names Under Albums', value: 'under' },
        ],
      },
      {
        name: 'filter_remastered_deluxe',
        description: 'Combine remastered and deluxe versions into the original album (Default: True).',
        type: 5, // BOOLEAN
        required: false,
      },
      {
        name: 'filter_greys',
        description: 'Filter out albums that have no cover art (Default: True).',
        type: 5, // BOOLEAN
        required: false,
      }
    ]
  },
  //#endregion

  //#region Rated Chart
  {
    "name": "top-chart",
    "description": "Generates a grid of the highest rated albums in the server.",
    "options": [
      {
        "name": "size",
        "description": "The dimensions of the chart grid (default: 3x3).",
        "type": 3,
        "required": false,
        "choices": [
          { name: '3x3', value: '3x3' },
          { name: '4x4', value: '4x4' },
          { name: '5x5 (default)', value: '5x5' },
          { name: '8x5', value: '8x5' },
          { name: '10x10', value: '10x10' },
          { name: '4x8', value: '4x8' },
          { name: '15x6', value: '15x6' },
        ]
      },
      {
        "name": "period",
        "description": "Filter by ratings from a specific time period.",
        "type": 3,
        "required": false,
        "choices": [
          { "name": "Last 7 Days", "value": "week" },
          { "name": "Last Month", "value": "month" },
          { "name": "Last Year", "value": "year" },
          { "name": "All Time", "value": "overall" }
        ]
      },
      {
        "name": "page",
        "description": "Which page of the rankings to display (default: 1).",
        "type": 4,
        "required": false
      },
      {
        "name": "genre",
        "description": "pass a genre name to generate a genre chart instead.",
        "type": 3,
        "required": false
      }
    ]
  },
  //#endregion

    //#region Rated Chart
  {
    "name": "top-unrated",
    "description": "Generates a grid of the highest rated albums in the server that you haven't rated!",
    "options": [
      {
        "name": "size",
        "description": "The dimensions of the chart grid (default: 3x3).",
        "type": 3,
        "required": false,
        "choices": [
          { name: '3x3', value: '3x3' },
          { name: '4x4', value: '4x4' },
          { name: '5x5 (default)', value: '5x5' },
          { name: '8x5', value: '8x5' },
          { name: '10x10', value: '10x10' },
          { name: '4x8', value: '4x8' },
          { name: '15x6', value: '15x6' },
        ]
      },
      {
        "name": "period",
        "description": "Filter by ratings from a specific time period.",
        "type": 3,
        "required": false,
        "choices": [
          { "name": "Last 7 Days", "value": "week" },
          { "name": "Last Month", "value": "month" },
          { "name": "Last Year", "value": "year" },
          { "name": "All Time", "value": "overall" }
        ]
      },
      {
        "name": "page",
        "description": "Which page of the rankings to display (default: 1).",
        "type": 4,
        "required": false
      },
      {
        "name": "genre",
        "description": "pass a genre name to generate a genre chart instead.",
        "type": 3,
        "required": false
      }
    ]
  },
  //#endregion
];

fetch(`https://discord.com/api/v10/applications/${applicationId}/commands`, {
  method: 'PUT',
  headers: {
    Authorization: `Bot ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify(commands),
})
  .then((res) => res.json())
  .then((data) => console.log('Successfully registered commands:', data))
  .catch(console.error);