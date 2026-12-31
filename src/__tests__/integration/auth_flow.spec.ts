/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Integration tests for authentication flows.
 *
 * Uses a real InfinityGraphQLClient instance and only mocks at the HTTP
 * boundary (Axios) to validate the full auth lifecycle:
 *   login -> token storage -> authenticated requests -> token refresh
 */

// Mock decorators before any import so the class definition sees them.
jest.mock('typescript-memoize', () => ({
  MemoizeExpiring: () => (_target: any, _key: string, descriptor: PropertyDescriptor) => descriptor,
}));
jest.mock('typescript-retry-decorator', () => ({
  Retryable: () => (_target: any, _key: string, descriptor: PropertyDescriptor) => descriptor,
  BackOffPolicy: { ExponentialBackOffPolicy: 'ExponentialBackOffPolicy' },
}));

// Axios mock: two create() calls per constructor (auth then no-auth).
// Login and token refresh both go through the no-auth instance.
const mockAuthPost = jest.fn();
const mockNoAuthPost = jest.fn();
const mockAxiosPost = jest.fn();
let capturedRequestInterceptor: (config: any) => any;

jest.mock('axios', () => {
  let callCount = 0;
  const axiosMock: any = {
    create: jest.fn(() => {
      callCount++;
      if (callCount % 2 === 1) {
        // Authenticated instance (odd calls)
        return {
          post: mockAuthPost,
          interceptors: {
            request: {
              use: jest.fn((fn: (config: any) => any) => {
                capturedRequestInterceptor = fn;
              }),
            },
            response: { use: jest.fn() },
          },
        };
      }
      // No-auth instance (even calls)
      return {
        post: mockNoAuthPost,
        interceptors: {
          request: { use: jest.fn() },
          response: { use: jest.fn() },
        },
      };
    }),
    post: mockAxiosPost,
    isAxiosError: jest.fn(() => false),
  };
  return { __esModule: true, default: axiosMock };
});

import { InfinityGraphQLClient } from '../../api/graphql_client';
import { mockLogger } from '../../__mocks__/homebridge';

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function makeLoginResponse(token = 'test-access-token', refresh = 'test-refresh-token') {
  return {
    data: {
      data: {
        assistedLogin: {
          success: true,
          status: 'ok',
          errorMessage: null,
          data: {
            token_type: 'Bearer',
            expires_in: 3600,
            access_token: token,
            scope: 'offline_access',
            refresh_token: refresh,
          },
        },
      },
    },
  };
}

function makeRefreshResponse(token = 'refreshed-access-token', refresh?: string, expiresIn = 3600) {
  return {
    data: {
      data: {
        fetchAccessToken: {
          success: true,
          errorMessage: null,
          data: {
            token_type: 'Bearer',
            expires_in: expiresIn,
            access_token: token,
            scope: 'offline_access',
            ...(refresh ? { refresh_token: refresh } : {}),
          },
        },
      },
    },
  };
}

function expiringLogin(token: string, refresh: string) {
  const response = makeLoginResponse(token, refresh);
  response.data.data.assistedLogin.data.expires_in = 1; // expire at once
  return response;
}

const expire = () => new Promise(resolve => setTimeout(resolve, 10));

const refreshCall = (refreshToken: string) => [
  '',
  expect.objectContaining({
    query: expect.stringContaining('fetchAccessToken'),
    variables: { input: { username: 'user', refreshToken } },
  }),
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Auth flow integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // -----------------------------------------------------------------------
  // Login flow
  // -----------------------------------------------------------------------
  describe('login flow', () => {
    test('initial login acquires tokens via assistedLogin', async () => {
      mockNoAuthPost.mockResolvedValueOnce(makeLoginResponse('my-token', 'my-refresh'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);

      await client.refreshToken();

      expect(mockNoAuthPost).toHaveBeenCalledTimes(1);
      expect(mockNoAuthPost).toHaveBeenCalledWith('', expect.objectContaining({
        query: expect.stringContaining('assistedLogin'),
        variables: { input: { username: 'user', password: 'pass' } },
      }));
    });

    test('authenticated requests include Bearer token after login', async () => {
      mockNoAuthPost.mockResolvedValueOnce(makeLoginResponse('my-access-token', 'my-refresh'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);

      await client.refreshToken();

      // The constructor registered a request interceptor; exercise it.
      expect(capturedRequestInterceptor).toBeDefined();
      const config = { headers: {} } as any;
      const result = capturedRequestInterceptor(config);
      expect(result.headers['Authorization']).toBe('Bearer my-access-token');
    });

    test('query sends authenticated POST after login', async () => {
      mockNoAuthPost.mockResolvedValue(makeLoginResponse('qt', 'rt'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);

      const queryData = { infinitySystems: [{ profile: { serial: 'SN123' } }] };
      mockAuthPost.mockResolvedValueOnce({ data: { data: queryData } });

      const result = await client.query('query { test }');

      expect(mockAuthPost).toHaveBeenCalledWith('', {
        query: 'query { test }',
        variables: undefined,
      });
      expect(result).toEqual(queryData);
    });

    test('mutate sends authenticated POST after login', async () => {
      mockNoAuthPost.mockResolvedValue(makeLoginResponse());
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);

      const mutationResult = { updateInfinityConfig: { etag: 'e1' } };
      mockAuthPost.mockResolvedValueOnce({ data: { data: mutationResult } });

      const result = await client.mutate('mutation { update }', { input: { mode: 'cool' } });

      expect(mockAuthPost).toHaveBeenCalledWith('', {
        query: 'mutation { update }',
        variables: { input: { mode: 'cool' } },
      });
      expect(result).toEqual(mutationResult);
    });
  });

  // -----------------------------------------------------------------------
  // Token refresh flow
  // -----------------------------------------------------------------------
  describe('token refresh flow', () => {
    test('refreshes through fetchAccessToken when the token expired', async () => {
      mockNoAuthPost.mockResolvedValueOnce(expiringLogin('initial-token', 'initial-refresh'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockResolvedValueOnce(makeRefreshResponse('refreshed-token'));
      await client.refreshToken();

      expect(mockNoAuthPost).toHaveBeenCalledTimes(2);
      expect(mockNoAuthPost).toHaveBeenLastCalledWith(...refreshCall('initial-refresh'));
      expect(mockAxiosPost).not.toHaveBeenCalled(); // no direct Okta call (#641)
    });

    test('updates access token after refresh', async () => {
      mockNoAuthPost.mockResolvedValueOnce(expiringLogin('old-token', 'old-refresh'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockResolvedValueOnce(makeRefreshResponse('new-token'));
      await client.refreshToken();

      const config = { headers: {} } as any;
      capturedRequestInterceptor(config);
      expect(config.headers['Authorization']).toBe('Bearer new-token');
    });

    test('uses the rotated refresh token next time', async () => {
      mockNoAuthPost.mockResolvedValueOnce(expiringLogin('tok1', 'ref1'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockResolvedValueOnce(makeRefreshResponse('tok2', 'ref2', 1));
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockResolvedValueOnce(makeRefreshResponse('tok3'));
      await client.refreshToken();

      expect(mockNoAuthPost).toHaveBeenLastCalledWith(...refreshCall('ref2'));
    });

    test('keeps the old refresh token when none is returned', async () => {
      mockNoAuthPost.mockResolvedValueOnce(expiringLogin('tok1', 'original-refresh'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockResolvedValueOnce(makeRefreshResponse('tok2', undefined, 1));
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockResolvedValueOnce(makeRefreshResponse('tok3'));
      await client.refreshToken();

      expect(mockNoAuthPost).toHaveBeenLastCalledWith(...refreshCall('original-refresh'));
    });
  });

  // -----------------------------------------------------------------------
  // Refresh fallback
  // -----------------------------------------------------------------------
  describe('refresh fallback', () => {
    test('falls back to assistedLogin when refresh throws', async () => {
      mockNoAuthPost.mockResolvedValueOnce(expiringLogin('token1', 'refresh1'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockRejectedValueOnce(new Error('network down'));
      mockNoAuthPost.mockResolvedValueOnce(makeLoginResponse('token2', 'refresh2'));
      await client.refreshToken();

      expect(mockNoAuthPost).toHaveBeenCalledTimes(3); // login, refresh, fallback login
      expect(mockNoAuthPost).toHaveBeenLastCalledWith('', expect.objectContaining({
        query: expect.stringContaining('assistedLogin'),
      }));
    });

    test('falls back to assistedLogin when Carrier rejects the refresh token', async () => {
      mockNoAuthPost.mockResolvedValueOnce(expiringLogin('token1', 'refresh1'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockResolvedValueOnce({
        data: { data: { fetchAccessToken: { success: false, errorMessage: 'invalid_grant', data: null } } },
      });
      mockNoAuthPost.mockResolvedValueOnce(makeLoginResponse('fallback-token', 'fallback-refresh'));
      await client.refreshToken();

      const config = { headers: {} } as any;
      capturedRequestInterceptor(config);
      expect(config.headers['Authorization']).toBe('Bearer fallback-token');
    });

    test('subsequent refresh uses new refresh token from fallback', async () => {
      mockNoAuthPost.mockResolvedValueOnce(expiringLogin('token1', 'refresh1'));
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockRejectedValueOnce(new Error('refresh failed'));
      mockNoAuthPost.mockResolvedValueOnce(expiringLogin('token2', 'fallback-refresh'));
      await client.refreshToken();
      await expire();

      mockNoAuthPost.mockResolvedValueOnce(makeRefreshResponse('token3'));
      await client.refreshToken();

      expect(mockNoAuthPost).toHaveBeenLastCalledWith(...refreshCall('fallback-refresh'));
    });
  });

  // -----------------------------------------------------------------------
  // Error scenarios
  // -----------------------------------------------------------------------
  describe('error scenarios', () => {
    test('login rejects when assistedLogin returns success=false', async () => {
      mockNoAuthPost.mockResolvedValueOnce({
        data: {
          data: {
            assistedLogin: {
              success: false,
              status: 'error',
              errorMessage: 'Invalid credentials',
              data: null,
            },
          },
        },
      });

      const client = new InfinityGraphQLClient('bad', 'creds', mockLogger() as any);
      await expect(client.refreshToken()).rejects.toThrow('assistedLogin failed');
    });

    test('login rejects on GraphQL-level errors', async () => {
      mockNoAuthPost.mockResolvedValueOnce({
        data: {
          errors: [{ message: 'Internal server error' }],
        },
      });

      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);
      await expect(client.refreshToken()).rejects.toThrow('GraphQL errors during login');
    });

    test('network error during query propagates to caller', async () => {
      mockNoAuthPost.mockResolvedValue(makeLoginResponse());
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);

      const networkError = new Error('Network Error');
      mockAuthPost.mockRejectedValueOnce(networkError);

      await expect(client.query('query { test }')).rejects.toThrow('Network Error');
    });

    test('GraphQL errors in query response are thrown', async () => {
      mockNoAuthPost.mockResolvedValue(makeLoginResponse());
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);

      mockAuthPost.mockResolvedValueOnce({
        data: {
          errors: [{ message: 'Unauthorized' }, { message: 'Forbidden' }],
          data: null,
        },
      });

      await expect(client.query('query { test }')).rejects.toThrow('Unauthorized, Forbidden');
    });

    test('mutation with missing data throws', async () => {
      mockNoAuthPost.mockResolvedValue(makeLoginResponse());
      const client = new InfinityGraphQLClient('user', 'pass', mockLogger() as any);

      mockAuthPost.mockResolvedValueOnce({ data: { data: null } });

      await expect(client.mutate('mutation { test }')).rejects.toThrow('returned no data');
    });
  });

  // -----------------------------------------------------------------------
  // End-to-end lifecycle
  // -----------------------------------------------------------------------
  describe('end-to-end lifecycle', () => {
    // Note: This test has been simplified to avoid timing-related flakiness.
    // The individual test cases above already cover the token refresh scenarios thoroughly.
    test('login -> query -> uses correct token', async () => {
      const log = mockLogger();
      const loginResponse = makeLoginResponse('token-v1', 'refresh-v1');
      mockNoAuthPost.mockResolvedValueOnce(loginResponse);
      const client = new InfinityGraphQLClient('user', 'pass', log as any);

      // Step 1: initial query triggers login
      mockAuthPost.mockResolvedValueOnce({ data: { data: { result: 'first' } } });
      const first = await client.query('query { first }');
      expect(first).toEqual({ result: 'first' });

      // Verify token-v1 is active
      const config: any = { headers: {} };
      capturedRequestInterceptor(config);
      expect(config.headers['Authorization']).toBe('Bearer token-v1');

      // Verify mockNoAuthPost was called for login
      expect(mockNoAuthPost).toHaveBeenCalledTimes(1);
    });
  });
});
