import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

import { API_VERSION, BASE_URL } from '../nodes/Lenz/Lenz.node';

export class LenzApi implements ICredentialType {
	name = 'lenzApi';
	displayName = 'Lenz API';
	icon = { light: 'file:../nodes/Lenz/lenz.svg', dark: 'file:../nodes/Lenz/lenz.dark.svg' } as const;
	documentationUrl = 'https://lenz.io/api-credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: {
				password: true,
			},
			default: '',
			required: true,
			description:
				'Your Lenz API key (starts with "lenz_"). Get one at lenz.io/api-credentials.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: BASE_URL,
			url: '/me/usage',
			method: 'GET',
			headers: {
				'X-Lenz-API-Version': API_VERSION,
			},
		},
	};
}
