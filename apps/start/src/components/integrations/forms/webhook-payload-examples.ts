export interface WebhookPayloadExample {
  label: string;
  expression: string;
}

export const WEBHOOK_PAYLOAD_EXAMPLES: WebhookPayloadExample[] = [
  {
    label: 'Rename fields',
    expression: `{
  "event": name,
  "userId": profileId,
  "timestamp": createdAt,
  "data": properties
}`,
  },
  {
    label: 'Flatten into properties',
    expression: `{
  "name": name ? name : "identify",
  "profileId": profileId,
  "timestamp": createdAt,
  "properties": $merge([properties, {
    "country": country,
    "city": city,
    "device": device,
    "os": os,
    "browser": browser,
    "path": path,
    "email": profile.email
  }])
}`,
  },
  {
    label: 'Chat message',
    expression: `(
  $parts := [
    $join([city, country], ", "),
    $join([browser, os], " / ")
  ][$ != ""];
  {
    "chat_id": "YOUR_CHAT_ID",
    "text": "New " & name
      & ($count($parts) > 0 ? " · " & $join($parts, " · ") : "")
  }
)`,
  },
  {
    label: 'Fixed body',
    expression: `{
  "type": "signup",
  "timestamp": $millis()
}`,
  },
];

export const WEBHOOK_PAYLOAD_FIELDS: { field: string; description: string }[] =
  [
    { field: 'name', description: 'Event name' },
    { field: 'profileId', description: 'Profile id' },
    { field: 'sessionId', description: 'Session id' },
    { field: 'createdAt', description: 'When the event happened (ISO 8601)' },
    { field: 'properties.*', description: 'Event properties' },
    {
      field: 'profile.*',
      description:
        "Profile fields (firstName, lastName, email, properties), when the rule's message uses a {{profile.…}} field",
    },
    { field: 'country, city, region', description: 'Location' },
    { field: 'device, os, browser', description: 'Device' },
    { field: 'path, origin, referrer', description: 'Page' },
  ];
